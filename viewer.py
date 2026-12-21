"""Local GDS workspace. Run python viewer.py or double-click Start Viewer.cmd."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
import hashlib, json, re, secrets, shutil, sys, tempfile, webbrowser

ROOT = Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'.deps'))
from scripts import build, progressive
from klayout import db

PRESET = json.loads((ROOT/'assets/example-stack.json').read_text())
SKY130 = json.loads((ROOT/'assets/sky130-stack.json').read_text())

work = ThreadPoolExecutor(max_workers=1)
jobs = {}
scenes = {}
imports = {}

class ViewerServer(ThreadingHTTPServer):
    # Windows otherwise permits two viewers to bind the same loopback port.
    allow_reuse_address = False
    # The browser asks for all visible masks in parallel on first paint.
    request_queue_size = 128

def inspect(layout,cell,fast=False):
    pairs,counts = progressive.inspect_pairs(layout,cell) if fast else {},{}
    store=db.DeepShapeStore()
    for i in ([] if fast else layout.layer_indexes()):
        if cell.bbox_per_layer(i).empty():
            continue
        info = layout.get_info(i)
        region = db.Region(cell.begin_shapes_rec(i),store)
        if not region.is_empty():
            pairs[info.layer,info.datatype] = region.bbox()
            counts[i]=region.count()
    if not pairs:
        raise ValueError('No polygon or path geometry in this cell.')
    known = None
    preset = []
    if all((n,d) in pairs for n,d,_,_ in PRESET):
        known,preset='GF180',PRESET
        if (41,0) in pairs and (81,0) in pairs:
            preset=PRESET[:-1]+[[46,0,'Metal 4','upper'],[41,0,'Via 4','via'],[81,0,'Metal 5','top']]
    elif {(65,20),(66,20),(67,20),(67,44),(68,20),(68,44),(69,20)} <= pairs.keys():
        known,preset='SKY130',SKY130
    roles = ['active','poly','contact','lower','metal','upper']
    rows = [row+[True] for row in preset if tuple(row[:2]) in pairs]
    if rows:
        while rows[-1][3]=='via':
            rows.pop()
        rows[-1][3]='top'
    included={tuple(row[:2]) for row in rows}
    for i,(n,d) in enumerate(sorted(pairs)):
        if (n,d) in included:
            continue
        role = 'top' if i==len(pairs)-1 else roles[i%len(roles)]
        rows.append([n,d,f'{n}/{d}',role,not known])
    return pairs,rows,known,counts

def process(job,folder,request):
    def progress(message,percent=None):
        if job.get('cancelled'):
            raise InterruptedError('Cancelled')
        job.update(message=message,percent=percent)
    try:
        progress('Reading layout hierarchy')
        path=folder/'input.gds'
        fast=path.stat().st_size>=16*1024*1024
        try:
            layout=progressive.read(path)
        except RuntimeError as exc:
            raise ValueError('Cannot read this layout. Choose a valid GDSII, compressed GDSII or OASIS file.') from exc
        roots=[c.name for c in layout.top_cells() if not c.is_ghost_cell()]
        if not roots:
            raise ValueError('No top cells in this file.')
        job['roots']=roots
        if len(roots)>1 and 'cell' not in request:
            job.update(status='choose')
            return
        name=request.get('cell',roots[0])
        if name not in roots:
            raise ValueError('Select a top cell.')
        cell=layout.cell(name)
        if any(layout.cell(i).is_ghost_cell() for i in cell.called_cells()):
            raise ValueError('The selected cell references missing cells. Export with its full hierarchy.')
        progress('Finding layers and dimensions')
        job.update(cell=name)
        pairs,rows,known,counts=inspect(layout,cell,fast)
        if not known and len(rows)>16 and 'rows' not in request:
            job.update(status='choose',rows=rows,known=False)
            return
        rows=request.get('rows',rows)
        mapping=[r[:4] for r in rows if r[4]]
        build.layer_specs(mapping)
        box=db.Box()
        for n,d,_,_ in mapping:
            box+=pairs[n,d]
        boundary=pairs.get((235,4) if known=='SKY130' else (0,0))
        if known and boundary is not None and boundary.contains(box.p1) and boundary.contains(box.p2):
            if boundary.width()<=box.width()*1.1 and boundary.height()<=box.height()*1.1:
                box=boundary
        if min(box.width(),box.height())<=0:
            raise ValueError('Empty layout bounds.')
        job.update(rows=rows,known=known,size=[round(x*layout.dbu,6) for x in [box.width(),box.height()]],dbu=layout.dbu)
        out=folder/job['id']
        out.mkdir()
        config=out/'stack.json'
        config.write_text(json.dumps(mapping))
        pixels=5760 if known and len(mapping)<=16 else max(512,min(3200,int(12000/len(mapping)**.5)))
        args=SimpleNamespace(map=config,title=name,bounds=box,pixels=pixels,
                             progress=progress,counts=counts)
        if fast or sum(counts.values())>=1000000:
            model=progressive.prepare(args,layout,cell,out,mapping)
            progress('Opening viewer',100)
            state={'layers':0}
            scenes[job['id']]=(path,out,model,state)
            for _,_,_,old in list(scenes.values()):
                if old is not state:
                    old['stop']=True
            progressive.refiners.submit(progressive.refine,path,out,model,box,pixels,state)
        else:
            build.build(args,layout,cell,out)
            progress('Opening viewer',100)
        job.update(status='ready')
    except Exception as exc:
        shutil.rmtree(folder/job['id'],ignore_errors=True)
        if job['id']==job['source']:
            (folder/'input.gds').unlink(missing_ok=True)
        job.update(status='error',message=str(exc)[:480] or 'Could not read this GDS file.')

class Handler(BaseHTTPRequestHandler):
    def handle(self):
        # Navigating away from a chip cancels its outstanding tile requests.
        try:
            super().handle()
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
            pass

    def respond(self,data,kind='application/json'):
        if kind=='application/json':
            data=json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Type',kind)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.end_headers()
        self.wfile.write(data)

    def valid(self):
        return self.headers.get('Host') in [f'{host}:{self.server.server_port}' for host in ('127.0.0.1','localhost')]

    def do_POST(self):
        if not self.valid() or self.headers.get('X-GDS')!='local':
            return self.send_error(403)
        length=int(self.headers.get('Content-Length',0))
        if match:=re.fullmatch(r'/([a-f0-9]{24})/viewport',self.path):
            scene=scenes.get(match[1])
            if not scene or not 0<length<=65536:
                return self.send_error(400)
            source,_,model,_=scene
            try:
                windows=json.loads(self.rfile.read(length))
                if not isinstance(windows,list) or not all(
                        isinstance(row,list) and len(row)==6 and
                        all(type(n) is int for n in row) for row in windows):
                    return self.send_error(400)
                data=work.submit(progressive.viewport,source,model,windows).result()
            except (ValueError,OverflowError,RuntimeError) as exc:
                print('Viewport error',exc,flush=True)
                return self.send_error(400)
            return self.respond(data,'application/octet-stream')
        key=secrets.token_hex(12)
        if self.path.startswith('/cancel/'):
            job=jobs.get(self.path[8:])
            if job and job['status']=='busy':
                job['cancelled']=True
            return self.respond({})
        if self.path=='/import':
            folder=temp/key
            folder.mkdir()
            digest=hashlib.sha256()
            try:
                with (folder/'input.gds').open('wb') as dest:
                    while length:
                        data=self.rfile.read(min(length,1024*1024))
                        if not data:
                            raise ConnectionAbortedError()
                        digest.update(data)
                        dest.write(data)
                        length-=len(data)
            except OSError:
                shutil.rmtree(folder,ignore_errors=True)
                return self.send_error(507)
            fingerprint=digest.digest()
            previous=imports.get(fingerprint)
            state=scenes[previous][-1] if previous in scenes else {}
            if previous and jobs[previous]['status'] in ('ready','choose') and (
                    state.get('done') or not (state.get('stop') or state.get('stopped'))):
                shutil.rmtree(folder)
                return self.respond(dict(id=previous))
            source=key
            request={}
        elif self.path=='/build':
            request=json.loads(self.rfile.read(length))
            source=request['source']
            if source not in jobs or jobs[source]['source']!=source:
                return self.send_error(404)
            folder=temp/source
        else:
            return self.send_error(404)
        jobs[key]=dict(id=key,source=source,status='busy',message='Opening layout')
        if key==source:
            imports[fingerprint]=key
        work.submit(process,jobs[key],folder,request)
        self.respond(dict(id=key))

    def do_GET(self):
        if not self.valid():
            return self.send_error(403)
        path=self.path.split('?')[0]
        if path.startswith('/status/'):
            key=path[8:]
            if key in jobs:
                job=jobs[key]
                if job['status']=='busy':
                    return self.respond({k:job.get(k) for k in ('status','message','percent')})
                return self.respond(job)
        if path=='/initial':
            return self.respond(dict(demo=(ROOT/'demo/model.js').exists()))
        if match:=re.fullmatch(r'/([a-f0-9]{24})/(quality|tiles/(\d+)\.bin|fine/(?:preview|lite|detail|\d+)\.webp)',path):
            scene=scenes.get(match[1])
            if scene:
                source,folder,model,state=scene
                if match[2]=='quality':
                    return self.respond(state)
                if match[3]:
                    try:
                        data=progressive.tile_bytes(source,folder,model,int(match[3]))
                    except Exception as exc:
                        print('Tile error',exc,flush=True)
                        return self.send_error(500)
                    return self.respond(data,'application/octet-stream')
                file=folder/match[2]
                if file.is_file():
                    return self.respond(file.read_bytes(),'image/webp')
                return self.send_error(404)
        if path=='/':
            page=(ROOT/'index.html').read_bytes().replace(b'<body class="landing">',b'<body class="landing" data-desktop>')
            return self.respond(page,'text/html; charset=utf-8')
        if path in ('/app.js','/app.css'):
            file=ROOT/path[1:]
        elif match:=re.fullmatch(r'/(demo|[a-f0-9]{24})/(index.html|die.css|tiles/\d+\.bin|(?:layout|die|model|tiles|prisms)\.js|(?:preview|lite|detail|layers/\d+)\.webp)',path):
            key,name=match.groups()
            if key=='demo':
                folder=ROOT/'demo'
            elif key in jobs and jobs[key]['status']=='ready':
                folder=temp/jobs[key]['source']/key
            else:
                return self.send_error(404)
            file=(ROOT/'assets' if name in ['die.js','prisms.js','layout.js','die.css'] else folder)/name
        else:
            return self.send_error(404)
        if not file.is_file():
            return self.send_error(404)
        kind={'.js':'text/javascript','.css':'text/css','.html':'text/html; charset=utf-8','.webp':'image/webp','.bin':'application/octet-stream'}[file.suffix]
        self.send_response(200)
        self.send_header('Content-Type',kind)
        self.send_header('Content-Length',str(file.stat().st_size))
        self.send_header('Cache-Control','private, max-age=3600' if file.suffix=='.bin' else 'no-store')
        self.end_headers()
        with file.open('rb') as src:
            shutil.copyfileobj(src,self.wfile,1024*1024)

    def log_message(self,*args):
        pass

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='gds-') as directory:
        temp=Path(directory)
        try:
            server=ViewerServer(('127.0.0.1',8765),Handler)
        except OSError:
            server=ViewerServer(('127.0.0.1',0),Handler)
        url=f'http://127.0.0.1:{server.server_port}/'
        print(url,flush=True)
        if '--no-browser' not in sys.argv:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
            for _,_,_,state in scenes.values():
                state['stop']=True
            work.shutdown(cancel_futures=True)
            progressive.shutdown()
