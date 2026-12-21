"""Run a browser-only import from a static subdirectory, with no backend."""
import os, sys, time, threading
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import viewer
from playwright.sync_api import sync_playwright

class Static(SimpleHTTPRequestHandler):
    def translate_path(self,path):
        assert path.startswith('/gds-viewer/'),path
        return super().translate_path(path[len('/gds-viewer'):])
    def log_message(self,*args): pass

def test(path):
    server=ThreadingHTTPServer(('127.0.0.1',0),Static)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='msedge',args=['--enable-unsafe-swiftshader'])
        page=browser.new_page()
        if 'offline' in sys.argv:
            page.context.set_offline(True)
        errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.on('console',lambda m:print(m.text[:200]))
        page.on('request',lambda r:errors.append(r.url) if r.method!='GET' else None)
        page.on('requestfailed',lambda r:print('failed',r.url))
        page.goto(Path('GDS Viewer.html').resolve().as_uri() if 'offline' in sys.argv else f'http://127.0.0.1:{server.server_port}/gds-viewer/')
        start=time.monotonic()
        page.locator('#input').set_input_files(path)
        page.locator('iframe:visible,aside:not(.busy):visible,dialog:visible').first.wait_for(timeout=180000)
        print(page.locator('body').inner_text()[:400],errors)
        f=page.frame_locator('iframe')
        f.locator('canvas:visible').wait_for(timeout=5000)
        print('First render',time.monotonic()-start)
        page.wait_for_timeout(800)
        page.screenshot(path='desktop.png')
        if 'wrapper' in sys.argv:
            f.get_by_label('Include Metal 5',exact=True).uncheck()
            f.get_by_role('button',name='Customize').click()
            f.get_by_label('Gold layer').select_option(index=2)
            f.locator('[data-action=top]').click()
            page.wait_for_timeout(900)
            page.screenshot(path='wrapper.png')
            f.locator('[data-action=dismiss]').click()
        f.locator('[data-action=top]').click()
        page.wait_for_timeout(700)
        f.locator('canvas[data-viewport]').wait_for(timeout=180000)
        print('Full geometry ready',time.monotonic()-start,flush=True)
        frames=f.locator('canvas').evaluate("""canvas=>new Promise(resolve=>{
          const box=canvas.getBoundingClientRect();
          let count=0, detailed=0;
          function zoom(){
            if(canvas.hasAttribute('data-mesh')) detailed++;
            canvas.dispatchEvent(new WheelEvent('wheel',{deltaY:-27,
              clientX:box.left+box.width/2,clientY:box.top+box.height/2}));
            if(++count<68) requestAnimationFrame(zoom);
            else resolve(detailed);
          }
          zoom();
        })""")
        print('Frames with mesh during zoom',frames,flush=True)
        assert frames>0
        f.locator('canvas[data-viewport]').wait_for(timeout=30000)
        page.screenshot(path='zoom.png')
        zoom_out=f.locator('canvas').evaluate("""canvas=>new Promise(resolve=>{
          const box=canvas.getBoundingClientRect();
          const samples=[];
          function step(){
            samples.push([parseFloat(document.querySelector('output').value),canvas.hasAttribute('data-mesh')]);
            canvas.dispatchEvent(new WheelEvent('wheel',{deltaY:42,
              clientX:box.left+box.width/2,clientY:box.top+box.height/2}));
            if(samples.length<44) requestAnimationFrame(step);
            else resolve(samples);
          }
          step();
        })""")
        print('Zoom out',zoom_out[0],zoom_out[-1])
        assert zoom_out[0][0]>zoom_out[-1][0]
        assert all(mesh for z,mesh in zoom_out if z>=10)
        mode=f.locator('.die-mode input')
        mode.check()
        for _ in range(7): f.locator('[data-action=in]').click()
        f.locator('canvas[data-viewport]').wait_for(timeout=30000)
        mode.uncheck()
        f.locator('canvas[data-viewport][data-mesh]').wait_for(timeout=15000)
        assert not mode.is_checked()
        print('Switched between viewport and full detail')
        f.get_by_role('button',name='Customize').click()
        f.get_by_label('Gold layer').select_option(index=2)
        if 'wrapper' not in sys.argv:
            import gzip
            page.locator('#input').set_input_files(dict(name='test.gds.gz',mimeType='application/gzip',
                                                        buffer=gzip.compress(path.read_bytes(),compresslevel=1)))
            page.locator('#file').get_by_text('test.gds.gz').wait_for(timeout=30000)
            f.locator('canvas:visible').wait_for()
        assert not errors,errors
        browser.close()
    server.shutdown()
    server.server_close()

if __name__=='__main__':
    test(Path(os.environ['WRAPPER']) if 'wrapper' in sys.argv else Path.home()/'Downloads/GDS_logs (13)/runs/wokwi/final/gds/tt_um_ace_dynoputer.gds')

