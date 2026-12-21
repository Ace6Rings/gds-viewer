"""Build a single HTML file that runs without a server or network."""
import base64
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
assets = root / 'assets'

def read(file):
    return file.read_text(encoding='utf-8-sig')

def build():
    wasm = base64.b64encode((assets/'coords.wasm').read_bytes()).decode()
    worker = f"self.coords=Uint8Array.from(atob('{wasm}'),c=>c.charCodeAt(0));\n"
    worker += "self.presets=["+read(assets/'example-stack.json')+","+read(assets/'sky130-stack.json')+"];\n"
    worker += read(assets/'local-worker.js')
    template = read(assets/'index.html').replace('<link rel="stylesheet" href="die.css">',
        '<style>'+read(assets/'die.css')+'</style>')
    for script in ('layout','die','prisms'):
        template = template.replace(f'<script defer src="{script}.js"></script>', '')
    scripts = '\n'.join(read(assets/(name+'.js')) for name in ('prisms','layout','die'))
    template = template.replace('</body>', '<script>'+scripts+'</script></body>')
    config = json.dumps(dict(worker=worker,template=template)).replace('<',r'\u003c')
    start = 'window.offline='+config+';\n'
    start += "offline.worker=URL.createObjectURL(new Blob([offline.worker],{type:'text/javascript'}));\n"
    js = (start+read(root/'app.js')).replace('</script>',r'<\/script>')
    page = read(root/'index.html').replace('<link rel="stylesheet" href="app.css">',
        '<style>'+read(root/'app.css')+'</style>').replace('<script src="app.js" defer></script>','')
    (root/'GDS Viewer.html').write_text(page.replace('</body>','<script>'+js+'</script></body>'),encoding='utf8')

if __name__=='__main__':
    build()
