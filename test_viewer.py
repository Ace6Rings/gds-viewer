import viewer,sys,gzip,os,time
from playwright.sync_api import sync_playwright
from pathlib import Path
from klayout import db

def sample():
    l=db.Layout()
    child=l.create_cell("TRACE")
    poly=db.Polygon([db.Point(x,y) for x,y in [(0,0),(90000,0),(80000,60000),(0,55000)]])
    poly.insert_hole(db.Box(10000,10000,40000,40000))
    child.shapes(l.layer(5,7)).insert(poly)
    child.shapes(l.layer(2,2)).insert(db.Path([db.Point(0,0),db.Point(10000,40000),db.Point(50000,40000)],3000))
    for name in ['A','B']:
        cell=l.create_cell(name)
        cell.insert(db.CellInstArray(child.cell_index(),db.Trans(1,True,-45000,-30000),db.Vector(80000,0),db.Vector(0,110000),2,2))
    l.write(str(viewer.temp/'sample.gds'))

def large(flat):
    layout=db.Layout()
    child=layout.create_cell('WIRE')
    child.shapes(layout.layer(2,0)).insert(db.Box(-5,0,21,16))
    child.shapes(layout.layer(3,0)).insert(db.Box(12,-3,31,23))
    top=layout.create_cell('ARRAY')
    top.insert(db.CellInstArray(child.cell_index(),db.Trans(),db.Vector(35,0),db.Vector(0,31),1100,1000))
    if flat:
        top.flatten(True)
    path=viewer.temp/('large.gds' if flat else 'large.oas')
    layout.write(str(path))
    print(path.name,path.stat().st_size)
    return path

import threading,tempfile
def compare_portfolio(page, frame):
    """Render the original portfolio code in the same browser at the same size."""
    from PIL import Image,ImageChops,ImageStat
    from io import BytesIO
    reference=Path.home()/'portfolio/viewer'
    canvas=frame.locator('canvas')
    box=canvas.bounding_box()
    ref=page.context.browser.new_page(reduced_motion='reduce')
    ref.set_viewport_size(dict(width=int(box['width'])+2,height=int(box['height'])+2))
    def fixture(route):
        name=route.request.url.split('/viewer/')[-1]
        if name=='reference':
            route.fulfill(content_type='text/html',body="""<!doctype html>
              <base href="/"><link rel="stylesheet" href="viewer/die.css">
              <style>body{margin:0}#gds .die{margin:0;height:100vh}</style>
              <div id="gds"></div><dialog id="expanded-die"></dialog>
              <script src="viewer/metal.js"></script><script src="viewer/prisms.js"></script>
              <script src="viewer/layout.js"></script><script src="viewer/die.js"></script>
              <script>function setTheme(){};showDie({id:'aceputerv2',title:'AceputerV2',
                 preview:'viewer/aceputerv2-preview.webp'})</script>""")
        elif (reference/name).resolve().is_relative_to(reference) and (reference/name).is_file():
            route.fulfill(path=reference/name)
        else:
            route.abort()
    ref.route('**/viewer/**',fixture)
    ref.goto(page.url+'viewer/reference')
    ref.locator('canvas').wait_for()
    for view in ['exploded','assembled']:
        if view=='assembled':
            frame.locator('[data-action=explode]').click()
            ref.locator('[data-action=explode]').click()
        ref.wait_for_timeout(1800)
        def pixels(el):
            return Image.open(BytesIO(el.screenshot())).convert('RGB')
        diff=ImageChops.difference(pixels(canvas),pixels(ref.locator('canvas')))
        # Exclude the surrounding toolbars and cell titles from the comparison.
        diff=diff.crop((200,52,diff.width-150,diff.height-52))
        error=sum(ImageStat.Stat(diff).mean)/3
        print(view,'mean RGB difference',round(error,2),'of 255')
        assert error<10
    ref.close()

if __name__=='__main__':
    tmp=tempfile.TemporaryDirectory()
    viewer.temp=Path(tmp.name)
    server=viewer.ViewerServer(("127.0.0.1",0),viewer.Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        b=pw.chromium.launch(channel='msedge',headless=True,args=['--enable-unsafe-swiftshader'])
        p=b.new_page(viewport={'width':1200,'height':760},reduced_motion='reduce')
        errors=[]
        p.on('requestfailed',lambda req:print('Failed',req.url,req.failure))
        p.on('pageerror',lambda err:errors.append(str(err)))
        p.on('console',lambda msg:print(msg.type,msg.text[:130]) if msg.type in ('warning','error') else None)
        p.goto(f'http://127.0.0.1:{server.server_port}/')
        f=p.frame_locator('iframe')
        def snap(name):
            f.locator('canvas').wait_for(timeout=12000)
            p.wait_for_timeout(1300)
            p.screenshot(path=name+'.png')
        p.locator('#empty').wait_for()
        def check_gold():
            f.locator('[data-action=customize]').click()
            gold=f.get_by_label('Gold layer')
            buttons=f.locator('.die-layers button')
            def swatch(i):
                return buttons.nth(i).evaluate("b => b.style.getPropertyValue('--metal')")
            assert gold.input_value()==buttons.first.get_attribute('value')
            assert swatch(0)=='#ffda83'
            previous=swatch(2)
            checked=f.locator('.die-layers input:checked').count()
            gold.select_option(index=2)
            assert swatch(2)=='#ffda83' and swatch(0)==previous
            assert f.locator('.die-layers input:checked').count()==checked
            f.locator('[data-action=defaults]').click()
            assert swatch(0)=='#ffda83' and swatch(2)==previous
            f.locator('[data-action=dismiss]').click()
        if 'mapping' in sys.argv:
            layout=db.Layout()
            top=layout.create_cell('LAYER_TEST')
            for i in range(21):
                top.shapes(layout.layer(i,1)).insert(db.Box(i,0,i+200,120))
            path=viewer.temp/'many.gds'
            layout.write(str(path))
            p.locator('#input').set_input_files(str(path))
            p.locator('#none').click()
            assert p.locator('footer button').is_disabled()
            p.locator('#all').click()
            assert p.locator('.row input:checked').count()==21
            p.locator('#none').click()
            p.locator('.row input[type=checkbox]').last.check()
            p.locator('footer button').click()
            f.get_by_text('20/1',exact=True).wait_for(state='attached',timeout=20000)
            assert f.locator('.die-layers input').count()==1
            # Cancel a rebuild while keeping the last successfully loaded model.
            p.locator('#edit').click()
            p.locator('#all').click()
            p.locator('footer button').click()
            p.locator('aside button').click()
            assert p.locator('aside').is_hidden() and f.locator('canvas').is_visible()
            print('Layer selection and cancellation passed')
        elif any(arg in sys.argv for arg in ('real','large','flat','wrapper')):
            if 'wrapper' in sys.argv:
                path=Path(os.environ['WRAPPER'])
            else:
                path=Path.home()/'Downloads/GDS_logs (13)/runs/wokwi/final/gds/tt_um_ace_dynoputer.gds' if 'real' in sys.argv else large('flat' in sys.argv)
            with p.expect_file_chooser() as chooser:
                p.locator('#empty').click()
            start=time.perf_counter()
            chooser.value.set_files(str(path))
            p.locator('#edit').wait_for(timeout=360000)
            f.locator('canvas[data-painted]' if viewer.scenes else 'canvas').wait_for(timeout=20000)
            print('Visible layers painted',round(time.perf_counter()-start,2))
            snap('real' if 'real' in sys.argv else 'wrapper' if 'wrapper' in sys.argv else 'large')
            print(p.locator('header').inner_text())
            if 'wrapper' in sys.argv:
                check_gold()
            if 'real' in sys.argv and (Path.home()/'portfolio/viewer/metal.js').exists():
                if viewer.scenes:
                    p.locator('#quality').wait_for(state='hidden',timeout=180000)
                    assert next(iter(viewer.scenes.values()))[-1]['done']
                compare_portfolio(p,f)
            with p.expect_response(lambda r:'/tiles/' in r.url and r.status==200,timeout=15000):
                f.locator('[data-action=top]').click()
                for _ in range(5):
                    f.locator('[data-action=in]').click()
            if 'wrapper' in sys.argv:
                zoomed=time.perf_counter()
                f.locator('canvas[data-viewport]').wait_for(timeout=15000)
                print('Full zoom viewport',round(time.perf_counter()-zoomed,2))
                p.screenshot(path='zoom.png')
                for _ in range(5):
                    f.locator('[data-action=in]').click()
                zoomed=time.perf_counter()
                f.locator('canvas[data-viewport]').wait_for(timeout=15000)
                print('Deep zoom viewport',round(time.perf_counter()-zoomed,2))
                f.locator('canvas[data-mesh]').wait_for(timeout=60000)
                print('Deep zoom mesh',round(time.perf_counter()-zoomed,2))
            p.wait_for_timeout(1200)
            print('Detail loaded')
            if 'wrapper' in sys.argv:
                assert f.locator('.die-layers input').count()==12
                previous=p.locator('iframe').get_attribute('src')
                begin=time.perf_counter()
                with p.expect_response(lambda r:'/status/' in r.url) as upload:
                    p.locator('#input').set_input_files(str(path))
                assert upload.value.url.endswith('/'+previous.split('/')[1])
                p.locator('aside').wait_for(state='hidden')
                f.locator('canvas[data-painted]').wait_for(timeout=15000)
                print('Repeat open',round(time.perf_counter()-begin,2))
                if 'refine' in sys.argv:
                    state=next(iter(viewer.scenes.values()))[-1]
                    while not state.get('done') and not state.get('stopped'):
                        p.wait_for_timeout(3000)
                        print('Fine masks',state,round(time.perf_counter()-start,1))
                    assert state['done']
                    f.locator('[data-action=reset]').click()
                    snap('refined')
        else:
            sample()
            p.screenshot(path='landing.png')
            p.set_viewport_size({'width':390,'height':824})
            p.screenshot(path='landing-mobile.png')
            p.set_viewport_size({'width':1200,'height':760})
            with p.expect_file_chooser():
                p.locator('#empty').click()
            p.locator('#demo').click()
            snap('desktop')
            check_gold()
            if 'compare' in sys.argv:
                compare_portfolio(p,f)
                f.locator('[data-action=explode]').click()
            for key in ['in','out','top','explode','explode','reset','customize']:
                f.locator('[data-action='+key+']').click()
            for scheme in ['red','blue','pink','original']:
                f.locator('[value='+scheme+']').click()
            f.locator('.die-spacing input').press('End')
            f.locator('[data-action=dismiss]').click()
            for el in f.locator('.die-layers input').all(): el.check()
            f.locator('.theme-switch').click()
            f.locator('.die-mode input').click()
            f.locator('.die-brightness input').press('End')
            snap('full')
            f.locator('.die-layers button').first.click()
            f.locator('.die-layers button').last.click()
            f.locator('[data-action=expand]').click()
            p.wait_for_timeout(400)
            print('fullscreen',p.evaluate('!!document.fullscreenElement'))
            f.locator('[data-action=expand]').click()
            p.set_viewport_size({'width':390,'height':824})
            snap('mobile')
            data=gzip.compress((viewer.temp/'sample.gds').read_bytes())
            transfer=p.evaluate_handle("""bytes=>{
              const dt=new DataTransfer();
              dt.items.add(new File([new Uint8Array(bytes)],'sample.gds.gz'));
              return dt;
            }""",list(data))
            p.locator('main').dispatch_event('drop',{'dataTransfer':transfer})
            p.locator('dialog').wait_for(timeout=6000)
            p.locator('#cell').select_option('B')
            p.locator('footer button').click()
            p.locator('#edit').wait_for(timeout=20000)
            snap('sample')
            p.locator('#edit').click()
            assert p.locator('.row').count()==2
            p.locator('.row input[type=checkbox]').first.uncheck()
            p.locator('.row input:not([type])').last.fill('Custom')
            p.locator('footer button').click()
            f.get_by_text('Custom',exact=True).wait_for(state='attached',timeout=15000)
            p.locator('#input').set_input_files(dict(name='bad.gds',mimeType='application/octet-stream',buffer=b'invalid'))
            p.locator('aside:not(.busy):not([hidden])').wait_for(timeout=7000)
            assert f.locator('canvas').is_visible()
            print('Rebuild and invalid file handling passed')
        assert not errors,errors
        b.close()
    server.shutdown()
    server.server_close()
    for _,_,_,state in viewer.scenes.values():
        state['stop']=True
    viewer.progressive.shutdown()
    viewer.work.shutdown(cancel_futures=True)
    tmp.cleanup()
