"""Large layouts: hierarchical first paint, accurate film masks and local meshes on demand."""
import html
import io
import json
import math
import multiprocessing
import os
import struct
import threading
import zlib
from contextlib import contextmanager
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, ThreadPoolExecutor, wait

import klayout.db as db
import klayout.lay as lay
import numpy as np
from PIL import Image

from . import build

# Keep only the last source resident. A previous tab can still request a tile.
_lock = threading.Lock()
_cached = None
_cache_path = None
refiners = ThreadPoolExecutor(max_workers=1, thread_name_prefix="coverage")
_workers = None
_pool_lock = threading.Lock()
_users = 0
_idle = None


def worker_limit(path):
    # Each process owns a KLayout database. Leave room for Windows, the
    # browser, the original hierarchy and the full-resolution surface.
    cores = os.cpu_count() or 2
    available = 4096
    if os.name == 'nt':
        import ctypes
        status = (ctypes.c_uint64*8)()
        status[0] = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(status):
            available = min(status[2],status[4]) // (1024**2)
    per_worker = 460 + max(280, path.stat().st_size // (1024**2))
    return max(1,min(10,cores//2,(available-2048)//per_worker))


def _release():
    global _workers
    with _pool_lock:
        if _users or _workers is None:
            return
        old,_ = _workers
        _workers = None
    old.shutdown()


@contextmanager
def pool_for(path):
    global _workers,_users,_idle
    with _pool_lock:
        if _idle:
            _idle.cancel()
        if _workers is None:
            # Avoid a second set of BLAS threads inside every process.
            os.environ['OPENBLAS_NUM_THREADS']='1'
            os.environ['MKL_NUM_THREADS']='1'
            count=worker_limit(path)
            _workers=(ProcessPoolExecutor(max_workers=count,
                       mp_context=multiprocessing.get_context('spawn')),count)
            print(f'Using {count} geometry workers',flush=True)
        _users+=1
    try:
        yield _workers
    finally:
        with _pool_lock:
            _users-=1
            if not _users:
                # Keep disk tiles, but return the per-worker KLayout copies
                # to the OS when nobody is refining or requesting new tiles.
                _idle=threading.Timer(90,_release)
                _idle.daemon=True
                _idle.start()


def shutdown():
    refiners.shutdown(cancel_futures=True)
    if _idle:
        _idle.cancel()
    if _workers:
        _workers[0].shutdown(cancel_futures=True)


def read(path):
    global _cached, _cache_path
    with _lock:
        if _cache_path != path:
            layout = db.Layout()
            options = db.LoadLayoutOptions()
            options.text_enabled = False
            options.properties_enabled = False
            layout.read(str(path),options)
            _cached, _cache_path = layout, path
        return _cached


def inspect_pairs(layout, cell):
    pairs = {}
    for index in layout.layer_indexes():
        bounds = cell.bbox_per_layer(index)
        if bounds.empty():
            continue
        info = layout.get_info(index)
        pairs[info.layer,info.datatype] = bounds
    return pairs


def dims(bounds, pixels):
    longest = max(bounds.width(),bounds.height())
    return tuple(max(1,round(v*pixels/longest)) for v in (bounds.width(),bounds.height()))


def write_mask(mask, spec, path):
    image = Image.new('RGB',mask.size,spec['pigment'])
    image.putalpha(mask)
    image.save(path,lossless=True,method=0)


def overlay(image, mask, spec):
    if spec['role'] != 'via' and spec['tiled']:
        image.paste(spec['pigment'],(0,0,*image.size),mask.point(lambda v:v*spec['opacity']))


def resident_surface(layout,cell,model,bounds):
    """Keep modest top-metal meshes at every zoom, as in the portfolio."""
    spec=model['layers'][-1]
    layer=layout.find_layer(*map(int,spec['pair'].split('/')))
    store=db.DeepShapeStore()
    region=db.Region(cell.begin_shapes_rec(layer),store)
    if region.count()>30000:
        return
    source=db.Region(cell.begin_shapes_rec(layer))
    if not source.non_rectilinear().is_empty():
        return
    rects=build.rectangles(source,bounds,spec['pair'])
    if len(rects)>100000:
        return
    spec.update(tiled=False,triangles=[],edges=[])
    model['overview'][-1]=rects.ravel().tolist()
    build.check(dict(layers=[spec],overview=model['overview'][-1:]),[],cell,layout,bounds,source)


def mask_view(layout,cell):
    # KLayout traverses the hierarchy natively and rasterizes the union into one
    # bit per sample. Keep one common viewport for every mask, including vias.
    view = lay.LayoutView()
    # The view takes ownership. Keep a reference-counted handle alive for
    # subsequent detail requests and reuse it when rebuilding a layer map.
    if hasattr(layout,'_view_handle'):
        view.show_layout(layout._view_handle,True)
    else:
        view.show_layout(layout,True)
        layout._view_handle = lay.LayoutHandle.find(layout)
    view.select_cell(cell.cell_index(),0)
    view.max_hier()
    view.set_config('text-visible','false')
    view.set_config('grid-visible','false')
    nodes = {}
    no_outline=view.add_line_style("No outline","........")
    for node in view.each_layer():
        node.visible = False
        node.line_style = no_outline
        node.dither_pattern = 0
        node.fill_color = node.frame_color = 0xffffff
        nodes[node.source_layer,node.source_datatype] = node
    return view,nodes


def viewport(path,model,windows):
    """Draw all visible layers together on the layout-owning thread."""
    if not 0 < len(windows) <= len(model['layers']):
        raise ValueError('Invalid layer count')
    layout = read(path)
    view,nodes = mask_view(layout,layout.cell(model['cell']))
    left,top = model['origin']
    payload = bytearray()
    budget = 64_000_000
    for index,x,y,step,w,h in windows:
        if (not 0 <= index < len(model['layers']) or not 1 <= step <= 2**31 or
                not 1 <= w <= 4096 or not 1 <= h <= 4096 or
                not 0 <= x < model['columns']*model['tile'] or
                not 0 <= y < model['rows']*model['tile'] or w*h > budget):
            raise ValueError('Invalid viewport')
        budget -= w*h
        node = nodes[tuple(map(int,model['layers'][index]['pair'].split('/')))]
        node.visible = True
        dbu = layout.dbu
        box = db.DBox((left+x)*dbu,(top-y-step*h)*dbu,(left+x+step*w)*dbu,(top-y)*dbu)
        bitmap = view.get_pixels_with_options_mono(w,h,1,box)
        node.visible = False
        # Preserve the one-bit image and mark background pixels transparent.
        with Image.open(io.BytesIO(bitmap.to_png_data())) as mask:
            data = io.BytesIO()
            mask.save(data,'PNG',transparency=0,compress_level=1)
            payload.extend(struct.pack('<I',data.tell()))
            payload.extend(data.getbuffer())
    return payload


def prepare(args, layout, cell, out, mapping):
    bounds = args.bounds
    specs = build.layer_specs(mapping)
    longest = max(bounds.width(),bounds.height())
    unit = 1440 / longest
    tile = math.ceil(longest / 48)
    cols, rows = [math.ceil(n/tile) for n in (bounds.width(),bounds.height())]
    for spec in specs:
        spec['tiled'] = True
    model = dict(cell=cell.name,dbu=layout.dbu,origin=[bounds.left,bounds.top],
                 width=bounds.width()*unit,height=bounds.height()*unit,umPerUnit=layout.dbu/unit,
                 unit=unit,columns=cols,rows=rows,tile=tile,layers=specs,
                 overview=[[] for _ in specs],streamed=True,progressive=True,viewport=True)
    resident_surface(layout,cell,model,bounds)
    for directory in ('layers','tiles','fine'):
        (out/directory).mkdir()
    (out/'model.js').write_text('const gdsModel = '+json.dumps(model)+';',encoding='ascii')
    page = (build.ASSETS/'index.html').read_text(encoding='utf-8')
    (out/'index.html').write_text(page.replace('{{TITLE}}',html.escape(cell.name)),encoding='utf-8')

    view,nodes = mask_view(layout,cell)
    size = dims(bounds,min(3072,args.pixels))
    composite = Image.new('RGB',size,'#0c1620')
    def finish(raw,index):
        spec = specs[index]
        mask = Image.open(io.BytesIO(raw)).convert('L').resize(size,Image.Resampling.LANCZOS)
        write_mask(mask,spec,out/'layers'/f'{index}.webp')
        return mask
    with ThreadPoolExecutor(max_workers=3) as pool:
        pending = []
        for i,(n,d,name,_) in enumerate(mapping):
            args.progress(f'Drawing {name} · layer {i+1} of {len(specs)}',5+90*i/len(specs))
            node = nodes[n,d]
            node.visible = True
            bitmap = view.get_pixels_with_options_mono(size[0]*2,size[1]*2,1,bounds.to_dtype(layout.dbu))
            node.visible = False
            pending.append(pool.submit(finish,bitmap.to_png_data(),i))
            if len(pending)>=4:
                overlay(composite,pending.pop(0).result(),specs[i-3])
        for spec,mask in zip(specs[len(specs)-len(pending):],pending):
            overlay(composite,mask.result(),spec)
    composite.resize(dims(bounds,1728),Image.Resampling.LANCZOS).save(out/'preview.webp',quality=94,method=1)
    return model


def _band(path, name, pair, left, bottom, right, step, nx, rows):
    layout = read(path)
    cell = layout.cell(name)
    layer = layout.find_layer(*map(int,pair.split('/')))
    strip = db.Box(left,bottom,right,bottom+rows*step)
    region = db.Region(cell.begin_shapes_rec_overlapping(layer,strip))
    values = region.merged().rasterize(strip.p1,db.Vector(step,step),nx,rows)
    area = np.asarray(values,dtype=np.float64)
    np.multiply(area,255/(step*step),out=area)
    np.clip(area,0,255,out=area)
    np.rint(area,out=area)
    return area[::-1].astype('uint8').tobytes()


def _bands(path,model,bounds,step,nx,ny,state):
    with pool_for(path) as (pool,count):
        yield from _render_bands(pool,count,path,model,bounds,step,nx,ny,state)


def _render_bands(pool,count,path,model,bounds,step,nx,ny,state):
    # Submit only one wave at a time. Interactive tile requests can jump
    # ahead of the remaining strips instead of waiting for the whole chip.
    pending = {}
    height = 128
    for i,spec in enumerate(model['layers']):
        for y in range(0,ny,height):
            if state.get('stop'):
                for future in pending:
                    future.cancel()
                return
            rows = min(height,ny-y)
            bottom = bounds.top-(y+rows)*step
            future=pool.submit(_band,path,model['cell'],spec['pair'],bounds.left,
                               bottom,bounds.right,step,nx,rows)
            pending[future]=(i,y,rows)
            if len(pending)>=max(1,count-1):
                for item in wait(pending,return_when=FIRST_COMPLETED).done:
                    yield (*pending.pop(item),item.result())
    for future,(i,y,rows) in pending.items():
        yield i,y,rows,future.result()


def refine(path, out, model, bounds, pixels, state):
    """Replace the first paint with area coverage. Never clip a diagonal to a strip."""
    try:
        w,h = dims(bounds,pixels)
        # Integer DBU pixel grid at or above target resolution. Crop the last
        # fractional pixel on resize rather than stretching features to fit.
        step = max(1,max(bounds.width(),bounds.height())//pixels)
        sx,sy = bounds.width()/step,bounds.height()/step
        nx,ny = math.ceil(sx),math.ceil(sy)
        composite = Image.new('RGB',(w,h),'#0c1620')
        dest = out/'fine'
        masks,received = {},{}
        next_layer = 0
        for i,y,rows,data in _bands(path,model,bounds,step,nx,ny,state):
            if state.get('stop'):
                return
            if i not in masks:
                masks[i]=Image.new('L',(nx,ny))
            masks[i].paste(Image.frombytes('L',(nx,rows),data),(0,y))
            received[i]=received.get(i,0)+rows
            while received.get(next_layer)==ny:
                spec=model['layers'][next_layer]
                full = masks.pop(next_layer).resize((w,h),Image.Resampling.LANCZOS,box=(0,0,sx,sy))
                overlay(composite,full,spec)
                small = full.resize(dims(bounds,min(3072,pixels)),Image.Resampling.LANCZOS)
                write_mask(small,spec,dest/f'{next_layer}.webp')
                next_layer+=1
                state['layers'] = next_layer
        if state.get('stop'):
            return
        for name,res,quality in [('preview',1728,94),('lite',3200,87),('detail',pixels,94)]:
            composite.resize(dims(bounds,min(res,pixels)),Image.Resampling.LANCZOS).save(dest/f'{name}.webp',quality=quality)
        state['done'] = True
    except Exception as exc:
        state['error'] = str(exc)
    finally:
        if not state.get('done'):
            state['stopped'] = True


def geometry(layout, model, index):
    """Encode only this viewport tile. Keep diagonal polygons intact across cuts."""
    size,cols = model['tile'],model['columns']
    y,x = divmod(index,cols)
    left,top = model['origin']
    left += x*size
    top -= y*size
    bounds = db.Box(left,top-size,left+size,top)
    cell = layout.cell(model['cell'])
    payload = bytearray()
    for spec in model['layers']:
        if not spec['tiled']:
            payload.extend(bytes(12))
            continue
        layer = layout.find_layer(*map(int,spec['pair'].split('/')))
        source = db.Region(cell.begin_shapes_rec_overlapping(layer,bounds))
        if source.is_empty():
            payload.extend(bytes(12))
            continue
        boxes,triangles,edges = build.split_geometry(source,bounds)
        rects = build.rectangles(boxes & bounds,bounds,spec['pair'])
        # The rectangle stream is identical to the static format. Polygon
        # vertices are signed because their owner may begin outside the tile.
        data = bytearray()
        build.pack(rects,[data],size,1)
        caps = np.asarray(triangles,dtype='<i4')
        walls = np.asarray(edges,dtype='<i4')
        record = dict(spec,triangles=caps.tolist())
        build.check(dict(layers=[record],columns=1,tile=size,overview=[[]]),
                    [data],cell,layout,bounds,source & bounds,clip=bounds)
        payload.extend(struct.pack('<II',len(caps),len(walls)))
        payload.extend(caps.tobytes())
        payload.extend(walls.tobytes())
        payload.extend(data)
    return zlib.compress(payload,2)


def _mesh(path,model,index):
    return geometry(read(path),model,index)


def tile_bytes(path,out,model,index):
    if not 0<=index<model['rows']*model['columns']:
        raise ValueError('Tile out of bounds')
    file = out/'tiles'/f'{index}.bin'
    if file.exists():
        return file.read_bytes()
    with pool_for(path) as (pool,_):
        data=pool.submit(_mesh,path,model,index).result()
    with _lock:
        if not file.exists():
            tmp=file.with_suffix('.part')
            tmp.write_bytes(data)
            tmp.replace(file)
    return data
