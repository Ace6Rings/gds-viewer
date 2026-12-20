import viewer,sys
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
    l.write('sample.gds')

import threading,tempfile
tmp=tempfile.TemporaryDirectory()
viewer.temp=Path(tmp.name)
server=viewer.ThreadingHTTPServer(("127.0.0.1",0),viewer.Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as pw:
    b=pw.chromium.launch(channel='msedge',headless=True,args=['--enable-unsafe-swiftshader'])
    p=b.new_page(viewport={'width':1200,'height':760},reduced_motion='reduce')
    p.on('pageerror',lambda err:print('ERROR',err))
    p.on('console',lambda msg:print(msg.type,msg.text[:130]) if msg.type in ('warning','error') else None)
    p.goto(f'http://127.0.0.1:{server.server_port}/')
    f=p.frame_locator('iframe')
    def snap(name):
        f.locator('canvas').wait_for(timeout=12000)
        p.wait_for_timeout(1300)
        p.screenshot(path=name+'.png')
    if 'real' in sys.argv:
        p.locator('#input').set_input_files(str(Path.home()/'Downloads/GDS_logs (13)/runs/wokwi/final/gds/tt_um_ace_dynoputer.gds'))
        p.locator('#edit').wait_for(timeout=360000)
        snap('real')
        print(p.locator('header').inner_text())
    else:
        sample()
        snap('desktop')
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
        p.locator('#input').set_input_files('sample.gds')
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
    b.close()

