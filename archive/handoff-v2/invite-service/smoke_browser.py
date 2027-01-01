"""Optional actual-browser UI smoke on synthetic loopback only. pip install playwright; install your chosen browser."""
import argparse
from contextlib import closing
from pathlib import Path
import tempfile
import threading
from wsgiref.simple_server import make_server
from server import App, Quiet, Store


def run(engine, executable=None):
    from playwright.sync_api import sync_playwright, expect
    with tempfile.TemporaryDirectory() as tmp, make_server("127.0.0.1",0,None,handler_class=Quiet) as httpd:
        origin="http://127.0.0.1:"+str(httpd.server_port)
        db=Store(str(Path(tmp)/"stand.sqlite"));_,codes=db.rotate(3,hours=48)
        httpd.set_app(App(db,origin))
        thread=threading.Thread(target=httpd.serve_forever,daemon=True);thread.start()
        try:
            with sync_playwright() as pw:
                options={"headless":True}
                if executable:options["executable_path"]=executable
                with getattr(pw,engine).launch(**options) as browser:
                    ctx=browser.new_context()
                    pg=ctx.new_page()
                    pg.goto(origin+"/#invite="+codes[0])
                    expect(pg.get_by_role("button",name="Начать работу")).to_be_visible()
                    assert pg.url==origin+"/" and db.status()["invitations"][0]["state"]=="available"
                    pg.get_by_role("button",name="Начать работу").click()
                    expect(pg.get_by_text("Учебный пациент 01",exact=False)).to_be_visible()
                    pg.reload();expect(pg.get_by_text("Учебный пациент 02",exact=False)).to_be_visible()
                    tab=ctx.new_page();tab.goto(origin+"/")
                    expect(tab.get_by_text("Для входа открой новое приглашение.")).to_be_visible()
                    tab.goto(origin+"/#invite="+codes[0])
                    tab.get_by_role("button",name="Начать работу").click()
                    expect(tab.get_by_text("Приглашение уже использовано",exact=False)).to_be_visible()
                    pg.close();fresh=ctx.new_page();fresh.goto(origin+"/")
                    expect(fresh.get_by_text("Для входа открой новое приглашение.")).to_be_visible()
                    tab.close();tab=ctx.new_page();tab.goto(origin+"/#invite="+codes[1])
                    tab.get_by_role("button",name="Начать работу").click();tab.get_by_role("button",name="Выйти").click()
                    expect(tab.get_by_text("Для входа открой новое приглашение.")).to_be_visible()
                    assert len(db.status()["sessions"])==2 and not db.status()["sessions"][1]["active"]
                    print(engine+": initial open, explicit exchange, refresh, new tab, used link, close/reopen, logout: PASS")
        finally:
            httpd.shutdown();thread.join(timeout=3)


if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("--engine",choices=("chromium","webkit","firefox"),default="chromium")
    p.add_argument("--executable");args=p.parse_args();run(args.engine,args.executable)
