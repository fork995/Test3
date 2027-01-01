"""Independent demo UI smoke; does not contact any clinic or remote server.
Run with Python + Playwright/Chromium/WebKit installed.
"""
import contextlib
import pathlib
import sys
import shutil
import tempfile
import threading
from wsgiref.simple_server import make_server
from playwright.sync_api import sync_playwright, expect, Error
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / "invite-service"))
from server import Store, App, Quiet

def run(browser, name, pw):
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(str(pathlib.Path(tmp) / 'smoke.sqlite'))
        # Port 0 lets the kernel allocate a free loopback port.
        with make_server('127.0.0.1',0,lambda e,s: [],handler_class=Quiet) as httpd:
            base=f'http://127.0.0.1:{httpd.server_port}'
            httpd.set_app(App(store, base))
            worker=threading.Thread(target=httpd.serve_forever,daemon=True);worker.start()
            try:
                _, codes=store.rotate(3, 24)
                ctx=browser.new_context(**(pw.devices['iPhone 13'] if name=='webkit' else {'viewport':{'width':1366,'height':768}}))
                page=ctx.new_page()
                page.goto(base)
                expect(page.locator('#note')).to_contain_text('новое приглашение')
                page.close()
                page=ctx.new_page();page.goto(base+'/#invite='+codes[0])
                expect(page.locator('#enter')).to_be_visible()
                assert store.status()['invitations'][0]['state']=='available'
                page.locator('#enter').click()
                expect(page.locator('#patients li')).to_have_count(2)
                assert '#invite' not in page.url
                page.reload();expect(page.locator('#patients li')).to_have_count(2)
                fresh=ctx.new_page();fresh.goto(base);expect(fresh.locator('#patients li')).to_have_count(0)
                fresh.close()
                other=browser.new_context()
                replay=other.new_page();replay.goto(base+'/#invite='+codes[0]);replay.locator('#enter').click()
                expect(replay.locator('#note')).to_contain_text('уже использовано')
                other.close()
                page.close()
                page=ctx.new_page();page.goto(base);expect(page.locator('#patients li')).to_have_count(0)
                second=ctx.new_page();second.goto(base+'/#invite='+codes[1]); second.locator('#enter').click()
                expect(second.locator('#patients li')).to_have_count(2)
                store.revoke();second.reload();expect(second.locator('#patients li')).to_have_count(0);expect(second.locator('#note')).to_contain_text('недействительна')
                ctx.close()
                print(f'{name}: PASS (direct/preview/redeem/reload/new tab/replay/close/revoke)')
            finally:
                httpd.shutdown();worker.join()

if __name__=='__main__':
    not_run=0
    with sync_playwright() as pw:
        for name in ('chromium','webkit'):
            engine=getattr(pw,name)
            args={}
            if not pathlib.Path(engine.executable_path).exists():
                if name=='chromium' and shutil.which('chromium'):
                    args={'executable_path':shutil.which('chromium')}
                else:
                    print(f'{name}: NOT RUN (browser binary unavailable)'); not_run+=1; continue
            try:
                browser=engine.launch(**args)
            except Error as exc:
                print(f'{name}: NOT RUN (browser failed to launch: {str(exc).splitlines()[0]})'); not_run+=1; continue
            with contextlib.closing(browser):
                run(browser,name,pw)

    if not_run:
        sys.exit(2)
