"""Synthetic, offline UI regression: python scripts/test-cinema-ticket-viewer.py.
Requires Playwright, Chromium, Pillow and reportlab; no actual ticket data or Blob calls.
"""
from playwright.sync_api import sync_playwright
from reportlab.graphics.barcode import qrencoder
from PIL import Image, ImageDraw
from base64 import b64encode
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
import json
import os
import shutil

html = (Path(__file__).resolve().parents[1] / 'index.html').read_text()
def png(value):
    qr = qrencoder.QRCode(None, qrencoder.QRErrorCorrectLevel.M)
    qr.addData(value); qr.make()
    scale, quiet = 10, 4
    im = Image.new('RGB', ((qr.getModuleCount()+2*quiet)*scale,)*2, 'white')
    draw = ImageDraw.Draw(im)
    for y, row in enumerate(qr.modules):
        for x, black in enumerate(row):
            if black:
                dx, dy = (x+quiet)*scale, (y+quiet)*scale
                draw.rectangle((dx,dy,dx+scale-1,dy+scale-1), fill='black')
    output = BytesIO(); im.save(output,format='PNG')
    return b64encode(output.getvalue()).decode()

images = [png('SYNTHETIC TEST TICKET ONE'), png('SYNTHETIC TEST TICKET TWO')]
now = datetime.now(timezone.utc)
fixture = [{'id':'synthetic-ticket','title':'Synthetic cinema','location':'Cinema test',
    'start':(now+timedelta(hours=3)).isoformat(),'end':(now+timedelta(hours=5)).isoformat(),
    'repeat':'none','imageUrl':'','scope':'family','note':'Test only.'}]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium') or shutil.which('google-chrome'), args=['--no-sandbox','--disable-dev-shm-usage'])
    for dims,mode,pin in [((910,665),'display','synthetic-pin'),((390,844),'admin','synthetic-pin'),((910,665),'display',''),((910,665),'display','wrong')]:
        c = b.new_context(viewport={'width':dims[0],'height':dims[1]},is_mobile=True,has_touch=True,device_scale_factor=2)
        calls = []
        def route(r):
            url = r.request.url
            if url.startswith('https://homedash.test/?'):
                r.fulfill(status=200,content_type='text/html',body=html); return
            if '/api/events' in url:
                r.fulfill(json={'events':fixture,'updatedAt':'synthetic'}); return
            if '/api/cinema-ticket' in url:
                calls.append(r.request.headers.get('x-admin-pin'))
                r.fulfill(status=200 if calls[-1]=='synthetic-pin' else 401,json={'images':images} if calls[-1]=='synthetic-pin' else {}); return
            if '/api/' in url:
                r.fulfill(json={}); return
            r.abort()
        c.route('**/*',route)
        c.add_init_script('localStorage.setItem("homeOrganizerAdminPin",'+json.dumps(pin)+');')
        page = c.new_page(); errors = []; page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto('https://homedash.test/?'+mode+'=1',wait_until='domcontentloaded')
        page.wait_for_timeout(800)
        if mode=='display':
            if page.locator('#heroTitle').text_content() != 'Synthetic cinema':
                page.locator('[data-upcoming-pick]').first.click(timeout=5000)
            page.wait_for_selector('#heroTitle:has-text("Synthetic cinema")',timeout=5000)
            page.locator('[data-hero-flip]').first.click()
        else:
            page.locator('[data-admin-card]').first.click(timeout=10000)
        if pin!='synthetic-pin':
            page.wait_for_timeout(500)
            assert page.locator('.cinema-ticket-open').count()==0
            assert page.locator('.cinema-ticket-fullscreen').count()==0
            assert (not calls) if not pin else (calls and all(v=='wrong' for v in calls))
            assert not errors, errors
            print('PASS unauthorized:',repr(pin), 'calls',len(calls))
            c.close(); continue
        btn = page.locator('.cinema-ticket-open').first
        btn.wait_for(state='visible',timeout=10000)
        print('Preview',mode,dims,btn.bounding_box())
        page.wait_for_timeout(1600)  # let initial screen-refit and event sync settle
        ticket_reads = len(calls)
        btn.click(timeout=5000)
        dialog=page.locator('.cinema-ticket-fullscreen[open]')
        dialog.wait_for(state='visible'); img=dialog.locator('img'); img.evaluate('(el)=>el.decode()')
        print('Overlay',mode,dialog.bounding_box(),img.bounding_box(),'fit',img.evaluate('(e)=>getComputedStyle(e).objectFit'),'calls',len(calls))
        assert img.get_attribute('src')=='data:image/png;base64,'+images[0]
        assert img.evaluate('(e)=>getComputedStyle(e).objectFit')=='contain'
        assert img.bounding_box()['width'] == img.bounding_box()['height']
        assert len(calls) == ticket_reads
        assert not page.evaluate('(qr)=>Object.values(localStorage).some(v=>v.includes(qr))',images[0])
        assert abs(dialog.bounding_box()['width']-dims[0])<2
        assert abs(dialog.bounding_box()['height']-dims[1])<2
        assert page.url=='https://homedash.test/?'+mode+'=1'
        # Rotation and standard viewport resizing keep the ticket layer open.
        page.set_viewport_size({'width':dims[1],'height':dims[0]})
        page.wait_for_timeout(1300)
        assert dialog.is_visible()
        assert abs(dialog.bounding_box()['width']-dims[1])<2
        page.set_viewport_size({'width':dims[0],'height':dims[1]})
        page.keyboard.press('Escape'); assert page.locator('.cinema-ticket-fullscreen').count()==0
        assert btn.is_visible()
        second=page.locator('.cinema-ticket-open').nth(1); second.click(); assert dialog.locator('img').get_attribute('src')=='data:image/png;base64,'+images[1]
        dialog.locator('button').click(); assert page.locator('.cinema-ticket-fullscreen').count()==0
        btn.click(); dialog.locator('.cinema-ticket-fullscreen-stage').click(position={'x':2,'y':2}); assert page.locator('.cinema-ticket-fullscreen').count()==0
        btn.click(); page.evaluate('window.dispatchEvent(new StorageEvent("storage",{key:"homeOrganizerAdminPin",newValue:null}));')
        assert page.locator('.cinema-ticket-fullscreen').count()==0 and page.locator('.cinema-ticket img[src]').count()==0
        assert not errors,errors
        print('PASS',mode,'access, open, contain, rotation, second ticket, Escape/X, PIN invalidation')
        c.close()
    b.close()
