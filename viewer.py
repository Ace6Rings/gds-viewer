"""Local GDS workspace. Run python viewer.py or double-click Start Viewer.cmd."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
import json, re, secrets, sys, tempfile, webbrowser

ROOT = Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'.deps'))
from scripts import build
from klayout import db

PRESET = json.loads((ROOT/'assets/example-stack.json').read_text())

work = ThreadPoolExecutor(max_workers=1)
jobs = {}

def inspect(layout,cell):
    pairs = {}
    for i in layout.layer_indexes():
        if cell.bbox_per_layer(i).empty():
            continue
        info = layout.get_info(i)
        region = db.Region(cell.begin_shapes_rec(i))
        if not region.is_empty():
            pairs[info.layer,info.datatype] = region.bbox()
    if not pairs:
        raise ValueError('No polygon or path geometry in this cell.')
    known = all((n,d) in pairs for n,d,_,_ in PRESET)
    roles = ['active','poly','contact','lower','metal','upper']
    rows = [row+[True] for row in PRESET] if known else []
    for i,(n,d) in enumerate(sorted(pairs)):
        if known and any(r[:2]==[n,d] for r in PRESET):
            continue
        role = 'top' if i==len(pairs)-1 else roles[i%len(roles)]
        rows.append([n,d,f'{n}/{d}',role,not known])
    return pairs,rows,known

def process(job,folder,request):
    try:
        layout=db.Layout()
        layout.read(str(folder/'input.gds'))
        if any(c.is_ghost_cell() for c in layout.each_cell()):
            raise ValueError('Layout has unresolved cells.')
        roots=[c.name for c in layout.top_cells()]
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
        job.update(message='Reading layers',cell=name)
        pairs,rows,known=inspect(layout,cell)
        if not known and len(rows)>16 and 'rows' not in request:
            job.update(status='choose',rows=rows,known=False)
            return
        rows=request.get('rows',rows)
        mapping=[r[:4] for r in rows if r[4]]
        build.layer_specs(mapping)
        box=db.Box()
        for n,d,_,_ in mapping:
            box+=pairs[n,d]
        if known and (0,0) in pairs and pairs[0,0].contains(box.p1) and pairs[0,0].contains(box.p2):
            boundary=pairs[0,0]
            if boundary.width()<=box.width()*1.1 and boundary.height()<=box.height()*1.1:
                box=boundary
        if min(box.width(),box.height())<=0:
            raise ValueError('Empty layout bounds.')
        job.update(rows=rows,known=known,size=[round(x*layout.dbu,6) for x in [box.width(),box.height()]],dbu=layout.dbu)
        out=folder/job['id']
        out.mkdir()
        config=out/'stack.json'
        config.write_text(json.dumps(mapping))
        args=SimpleNamespace(map=config,title=name,bounds=box,pixels=3072 if len(mapping)<=16 else 1536,
                             progress=lambda message:job.update(message=message))
        build.build(args,layout,cell,out)
        job.update(status='ready')
    except Exception as exc:
        job.update(status='error',message=str(exc)[:480] or 'Could not read this GDS file.')

class Handler(BaseHTTPRequestHandler):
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
        key=secrets.token_hex(12)
        if self.path=='/import':
            folder=temp/key
            folder.mkdir()
            with (folder/'input.gds').open('wb') as dest:
                while length:
                    data=self.rfile.read(min(length,1024*1024))
                    if not data:
                        return
                    dest.write(data)
                    length-=len(data)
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
        work.submit(process,jobs[key],folder,request)
        self.respond(dict(id=key))

    def do_GET(self):
        if not self.valid():
            return self.send_error(403)
        path=self.path.split('?')[0]
        if path.startswith('/status/'):
            key=path[8:]
            if key in jobs:
                return self.respond(jobs[key])
        if path=='/initial':
            return self.respond(dict(demo=(ROOT/'demo/model.js').exists()))
        if path in ('/','/app.js','/app.css'):
            file=ROOT/('index.html' if path=='/' else path[1:])
        elif match:=re.fullmatch(r'/(demo|[a-f0-9]{24})/(index.html|die.css|(?:layout|die|model|tiles|prisms)\.js|(?:preview|lite|detail|layers/\d+)\.webp)',path):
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
        self.respond(file.read_bytes(),{'.js':'text/javascript','.css':'text/css','.html':'text/html; charset=utf-8','.webp':'image/webp'}[file.suffix])

    def log_message(self,*args):
        pass

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='gds-') as directory:
        temp=Path(directory)
        try:
            server=ThreadingHTTPServer(('127.0.0.1',8765),Handler)
        except OSError:
            server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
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
            work.shutdown(cancel_futures=True)
