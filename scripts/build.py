"""Build a local static GDS viewer. Requires Python 3.10+, klayout, numpy, Pillow."""
import argparse
import base64
import html
import json
from pathlib import Path
import shutil
import struct
import tempfile
import zlib

import klayout.db as db
import numpy as np
from PIL import Image, ImageDraw, ImageChops

ASSETS = Path(__file__).resolve().parents[1] / "assets"
# Palette slot, illustrative thickness, metal, mask pigment, opacity.
STYLES = {
    "active": (0, .20, "#508375", "#577f70", .42),
    "poly": (1, .26, "#bd805a", "#b58c61", .28),
    "contact": (2, .40, "#eacead", "#d7b890", .50),
    "lower": (3, .40, "#629eaa", "#54848b", .72),
    "via": (4, .48, "#e5a35e", "#dcb17a", .68),
    "metal": (5, .48, "#70c6ab", "#77b8a0", .66),
    "upper": (7, .58, "#c2d9ba", "#b6d0b3", .70),
    "top": (9, 1.05, "#ffda83", "#ffda83", .80),
}


def layer_specs(mapping):
    result, seen = [], set()
    for number, datatype, name, role in mapping:
        pair = f"{number}/{datatype}"
        if pair in seen or role not in STYLES or not isinstance(name, str) or not name.strip():
            raise ValueError(f"Check layer {pair}, name and role {role!r}")
        seen.add(pair)
        slot, depth, color, ink, opacity = STYLES[role]
        if role == "via":
            slot = min(8, 4 + 2 * sum(s["role"] == role for s in result))
            if slot == 6:
                depth, color, ink = .52, "#f4c587", "#f3ce92"
            elif slot == 8:
                depth, color, ink = .65, "#e59d60", "#efad6a"
        result.append(dict(pair=pair, name=name, role=role, material=slot, thickness=depth,
                           metal=color, pigment=ink, opacity=opacity))
    if not result or result[-1]["role"] != "top" or any(s["role"] == "top" for s in result[:-1]):
        raise ValueError("Specify exactly one top layer as the last entry.")
    return result


def split_geometry(source, bounds):
    straight, sloped = source.merged().split_rectilinear()
    triangles, edges = [], []
    def xy(pt):
        return [pt.x - bounds.left, bounds.top - pt.y]
    for poly in sloped.each():
        for tri in poly.delaunay().each():
            for pt in tri.each_point_hull():
                triangles.extend(xy(pt))
        for edge in poly.each_edge():
            edges.extend(xy(edge.p1) + xy(edge.p2))
    return straight, triangles, edges


def rectangles(source, bounds, pair):
    if source.is_empty():
        return np.empty((0,4), dtype=np.int64)
    parts = source.merged().decompose_trapezoids_to_region()
    def values():
        for p in parts.each():
            if not p.is_box():
                raise ValueError(f"Non-Manhattan geometry on {pair}. Use a polygon renderer.")
            b = p.bbox()
            yield b.left - bounds.left
            yield bounds.top - b.top
            yield b.width()
            yield b.height()
    return np.fromiter(values(), dtype=np.int64).reshape(-1, 4)


def accumulate(grid, rects, width, height):
    # Exact subpixel box coverage via an integrated 2D difference grid.
    # Input is disjoint, so each area contributes exactly once.
    h, w = grid.shape[0]-2, grid.shape[1]-2
    for start in range(0, len(rects), 100000):
        x, y, dx, dy = rects[start:start + 100000].T
        for X, Y, sign in [(x,y,1), (x+dx,y,-1), (x,y+dy,-1), (x+dx,y+dy,1)]:
            X, Y = X * (w / width), Y * (h / height)
            i, j = X.astype(int), Y.astype(int)
            for u, fx in enumerate((1-(X-i), X-i)):
                for v, fy in enumerate((1-(Y-j), Y-j)):
                    np.add.at(grid, (j+v, i+u), sign * fx * fy)


def coverage(grid):
    grid.cumsum(0, out=grid)
    grid.cumsum(1, out=grid)
    grid.clip(0,1,out=grid)
    grid *= 255
    np.rint(grid,out=grid)
    return Image.fromarray(grid[:-2,:-2].astype('uint8'))


def pack(rects, tiles, size, columns):
    # Clip crossings at integer database coordinates before delta coding.
    x, y, w, h = rects.T
    right, bottom = x+w, y+h
    for index, buf in enumerate(tiles):
        ox, oy = (index % columns) * size, (index // columns) * size
        hit = (x < ox+size) & (right > ox) & (y < oy+size) & (bottom > oy)
        a, b = np.maximum(x[hit]-ox, 0), np.maximum(y[hit]-oy, 0)
        c, d = np.minimum(right[hit]-ox, size)-a, np.minimum(bottom[hit]-oy, size)-b
        order = np.lexsort((a,b))
        fields = np.stack((a,b,c,d))[:,order].astype('<u4')
        fields[:2,1:] = np.diff(fields[:2], axis=1)
        buf.extend(struct.pack('<I', len(a)))
        buf.extend(fields.tobytes(order='C'))


def check(model, encoded, cell, layout, bounds, region=None, clip=None):
    # Read the written payload, including tile order, signed origin and Y flip.
    offsets = [0] * len(encoded)
    for i, spec in enumerate(model["layers"]):
        pair = spec["pair"]
        layer = layout.find_layer(*map(int, pair.split('/')))
        source = db.Region(cell.begin_shapes_rec(layer)) if region is None else region
        recovered = db.Region()
        def add(rects):
            for x, y, w, h in rects:
                x, y = x+bounds.left, bounds.top-y
                recovered.insert(db.Box(x, y-h, x+w, y))
        if spec["role"] == "top" and not spec.get('tiled'):
            add(np.array(model["overview"][i],dtype=np.int64).reshape(-1,4).tolist())
        else:
            for k, buf in enumerate(encoded):
                pos = offsets[k]
                count = struct.unpack_from('<I', buf, pos)[0]
                fields = np.frombuffer(buf, '<u4', count*4, pos+4).reshape(4,-1).copy()
                offsets[k] += 4 + count*16
                fields[:2] = fields[:2].cumsum(axis=1, dtype=np.uint32)
                coords = fields.astype(np.int64)
                row, col = divmod(k, model["columns"])
                coords[0] += col * model["tile"]
                coords[1] += row * model["tile"]
                add(coords.T.tolist())
        triangles = spec["triangles"]
        for k in range(0,len(triangles),6):
            recovered.insert(db.Polygon([db.Point(bounds.left + triangles[j], bounds.top - triangles[j+1])
                                         for j in range(k,k+6,2)]))
        mismatch = source ^ (recovered & clip if clip is not None else recovered)
        if not mismatch.is_empty():
            raise ValueError(f"Geometry mismatch on {pair} at {mismatch.bbox()}")
        if region is None:
            print(f"{pair} {spec['name']} passed polygon XOR", flush=True)
    if offsets != [len(t) for t in encoded]:
        raise ValueError("Unexpected trailing tile data")

def can_slice(cell, layer):
    # Never introduce a new rounded vertex on a diagonal at a strip boundary.
    store = db.DeepShapeStore()
    region = db.Region(cell.begin_shapes_rec(layer),store)
    region.merged_semantics = False
    return region.non_rectilinear().is_empty()


def live_layer(args, cell, layout, layer, model, spec, bounds, out, size, progress):
    """Bound peak memory by writing each verified strip before expanding the next."""
    cols, rows, tile = model['columns'], model['rows'], model['tile']
    dense = args.counts[layer] >= 300000 and can_slice(cell,layer)
    step = 1 if dense else rows
    grid = None
    overview = []
    spec.update(triangles=[],edges=[])
    model['overview'].append([])
    for start in range(0,rows,step):
        progress(start/rows)
        offset = start*tile
        strip = db.Box(bounds.left,max(bounds.bottom,bounds.top-offset-step*tile),
                       bounds.right,bounds.top-offset)
        if dense:
            source = db.Region(cell.begin_shapes_rec_overlapping(layer,strip)) & strip
            boxes = source
        else:
            source = db.Region(cell.begin_shapes_rec(layer))
            boxes,spec['triangles'],spec['edges'] = split_geometry(source,bounds)
        rects = rectangles(boxes,strip,spec['pair'])
        del boxes
        spec['tiled'] = spec['role']!='top' or dense or len(rects)>100000
        buffers = []
        if spec['tiled']:
            buffers = [bytearray() for _ in range(cols*step)]
            pack(rects,buffers,tile,cols)
            if grid is None:
                grid = np.zeros((size[1]+2,size[0]+2),dtype=np.float64)
            rects[:,1] += offset
            accumulate(grid,rects,bounds.width(),bounds.height())
            # Keep the broad lower routing reflective at overview scale, as in
            # the portfolio. Small wires remain in the mask and zoom tiles.
            if spec['role'] in ('lower','metal','upper') and overview is not None:
                w,h = rects[:,2:].T * model['unit']
                broad = rects[(w>=.9) & (h>=.9) & (w*h>=10)]
                if len(overview)+broad.size > 4*12000:
                    overview = None
                else:
                    overview.extend(broad.ravel().tolist())
        else:
            model['overview'][-1] = rects.ravel().tolist()
        del rects
        part = dict(columns=cols,tile=tile,layers=[spec],overview=model['overview'][-1:])
        check(part,buffers,cell,layout,strip,source)
        del source
        for index, data in enumerate(buffers,start*cols):
            with (out/'tiles'/f'{index}.bin').open('ab') as dest:
                dest.write(data)
    if overview:
        model['overview'][-1] = overview
    print(f"{spec['pair']} passed polygon XOR",flush=True)
    return coverage(grid) if grid is not None else None


def build(args, layout, cell, out):
    mapping = json.loads(args.map.read_text(encoding="utf-8-sig"))
    specs = layer_specs(mapping)
    bounds = getattr(args, "bounds", None) or cell.bbox()
    width, height = bounds.width(), bounds.height()
    if min(width, height) <= 0:
        raise ValueError("Empty cell bounds")
    longest = max(width, height)
    tile = (longest + 19) // 20
    unit = 1440 / longest
    columns, rows = (width+tile-1)//tile, (height+tile-1)//tile
    live = hasattr(args,'counts')
    if live:
        (out/'tiles').mkdir()
    else:
        tiles = [bytearray() for _ in range(columns * rows)]
    model = dict(cell=cell.name, dbu=layout.dbu, origin=[bounds.left,bounds.top], width=width*unit, height=height*unit, umPerUnit=layout.dbu/unit, unit=unit,
                 columns=columns, rows=rows, tile=tile, layers=specs, overview=[],streamed=live)
    def dims(res):
        return tuple(max(1, round(n * min(args.pixels, res) / longest)) for n in (width,height))
    masks = out / 'layers'
    masks.mkdir()
    composite = Image.new("RGB", dims(args.pixels), "#0c1620")
    for i, ((n,d,_,role), spec) in enumerate(zip(mapping,specs)):
        layer = layout.find_layer(n,d)
        if layer is None:
            raise ValueError(f"Missing layer {n}/{d}")
        if live:
            def progress(fraction):
                args.progress(f"Building {spec['name']} · layer {i+1} of {len(specs)}",90*(i+fraction)/len(specs))
            mask = live_layer(args,cell,layout,layer,model,spec,bounds,out,composite.size,progress)
            if mask is None:
                continue
        else:
            source = db.Region(cell.begin_shapes_rec(layer))
            if source.is_empty():
                raise ValueError(f"No polygons on {n}/{d}")
            boxes, spec["triangles"], spec["edges"] = split_geometry(source,bounds)
            rects = rectangles(boxes, bounds, spec["pair"])
            del source, boxes
            if role == "top":
                model["overview"].append(rects.ravel().tolist())
                continue
            model["overview"].append([])
            pack(rects, tiles, tile, columns)
            grid = np.zeros((composite.height+2,composite.width+2),dtype=np.float64)
            accumulate(grid,rects,width,height)
            mask = coverage(grid)
            del grid
        if spec["triangles"]:
            w,h = composite.size
            extra = Image.new("L",(2*w,2*h))
            pen = ImageDraw.Draw(extra)
            t = spec["triangles"]
            for k in range(0,len(t),6):
                pen.polygon([(t[j]*2*w/width,t[j+1]*2*h/height) for j in range(k,k+6,2)],fill=255)
            mask = ImageChops.lighter(mask,extra.resize((w,h),Image.Resampling.LANCZOS))
        if role != 'via':
            composite.paste(spec['pigment'], (0,0,*composite.size),
                            mask.point(lambda p: p * spec['opacity']))
        small = mask.resize(dims(3072), Image.Resampling.LANCZOS)
        image = Image.new("RGB", small.size, spec['pigment'])
        image.putalpha(small)
        image.save(masks/f'{i}.webp', lossless=True, method=3)
    if live:
        args.progress("Finishing surface textures",90)
    for name, res, quality in [('preview',1728,94), ('lite',3200,87), ('detail',args.pixels,94)]:
        composite.resize(dims(res), Image.Resampling.LANCZOS).save(out/f"{name}.webp", quality=quality)
    def store(name, prefix, obj):
        path = out/name
        if live:
            with path.open('w',encoding='ascii') as dest:
                dest.write(prefix)
                json.dump(obj,dest,separators=(',',':'))
                dest.write(';')
            return obj
        path.write_text(prefix + json.dumps(obj,separators=(',',':')) + ';',encoding='ascii')
        return json.loads(path.read_text(encoding='ascii')[len(prefix):-1])
    model = store('model.js','const gdsModel = ',model)
    if live:
        for k,path in enumerate((out/'tiles').glob('*.bin')):
            args.progress("Compressing detail tiles",95+5*k/(columns*rows))
            path.write_bytes(zlib.compress(path.read_bytes(),3))
    else:
        payload = [base64.b64encode(zlib.compress(t,6)).decode('ascii') for t in tiles]
        payload = store('tiles.js','window.gdsTiles = ',payload)
        check(model, [zlib.decompress(base64.b64decode(s)) for s in payload], cell, layout, bounds)
    for name in ('die.js','die.css','layout.js','prisms.js'):
        shutil.copyfile(ASSETS/name,out/name)
    page = (ASSETS/'index.html').read_text(encoding='utf-8')
    (out/'index.html').write_text(page.replace('{{TITLE}}',html.escape(args.title or cell.name)),
                                  encoding='utf-8')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('gds',type=Path)
    p.add_argument('--cell',help='Exact cell name if multiple top cells exist')
    p.add_argument('--map',type=Path,help='Bottom-to-top layer JSON. Omit to inspect only.')
    p.add_argument('--title',help='Public display name')
    p.add_argument('--out',type=Path,help='New output directory')
    p.add_argument('--pixels',type=int,default=5760,help='Longest preview texture side, 256 to 8192')
    args = p.parse_args()
    layout = db.Layout()
    layout.read(str(args.gds))
    print("Micrometres per database unit", layout.dbu)
    roots = layout.top_cells()
    for root in roots:
        print("Top cell", root.name, "bounds (DBU)", root.bbox())
    if bool(args.map) != bool(args.out):
        p.error("Supply --map and --out together")
    cell = layout.cell(args.cell) if args.cell else (roots[0] if len(roots)==1 else None)
    if cell is None:
        p.error("Choose an existing cell using --cell")
    print("Selected", cell.name, "bounds (DBU)", cell.bbox())
    if not args.map:
        for i in layout.layer_indexes():
            b = cell.bbox_per_layer(i)
            if not b.empty():
                info = layout.get_info(i)
                print(f"{info.layer}/{info.datatype}", b)
        return
    if args.out.exists():
        p.error("Output directory already exists. Choose a new path.")
    if not 256 <= args.pixels <= 8192:
        p.error("Use --pixels between 256 and 8192")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out.parent) as folder:
        temp = Path(folder)/'viewer'
        temp.mkdir()
        build(args, layout, cell, temp)
        temp.rename(args.out)
    print("Verified viewer written to", args.out)


if __name__ == '__main__':
    main()
