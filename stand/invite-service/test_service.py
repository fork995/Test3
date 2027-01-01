import concurrent.futures
import contextlib
import http.cookiejar
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from wsgiref.simple_server import make_server
from server import App, DAY, Denied, Quiet, Store, origin_check

HERE=Path(__file__).resolve().parent


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path=os.path.join(self.temp.name,"store.db")
        self.now=2_000_000_000
        self.store=Store(self.path,lambda:self.now)

    def test_capacity_rotation_and_status_without_secrets(self):
        for count in (0,4):
            with self.assertRaises(ValueError): self.store.rotate(count,hours=72)
        _,codes=self.store.rotate(hours=72)
        self.assertEqual(len(set(codes)),3)
        secrets=[]
        for code in codes:
            t,b,_=self.store.redeem(code); secrets.extend((code,t,b))
        status=json.dumps(self.store.status())
        self.assertFalse(any(s in status for s in secrets))
        self.assertEqual(len(self.store.status()["sessions"]),3)
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            dump="".join(db.iterdump())
        self.assertFalse(any(s in dump for s in secrets))
        self.store.rotate(1,hours=72)
        with self.assertRaises(Denied): self.store.inspect(t,b)

    def test_rotation_revokes_unredeemed_and_active(self):
        _,codes=self.store.rotate(hours=72); t,b,_=self.store.redeem(codes[0])
        _,new=self.store.rotate(hours=72)
        with self.assertRaises(Denied):self.store.redeem(codes[1])
        with self.assertRaises(Denied):self.store.inspect(t,b)
        self.store.redeem(new[0])

    def test_atomic_concurrent_single_use(self):
        _,(code,)=self.store.rotate(1,hours=72)
        n=8; barrier=threading.Barrier(n)
        def redeem(_):
            barrier.wait(5)
            try:self.store.redeem(code); return 1
            except Denied:return 0
        with concurrent.futures.ThreadPoolExecutor(n) as pool:
            self.assertEqual(sum(pool.map(redeem,range(n))),1)
        self.assertEqual(len(self.store.status()["sessions"]),1)

    def test_unused_expires_at_24h_not_active_session(self):
        _,codes=self.store.rotate(hours=72)
        t,b,end=self.store.redeem(codes[0]); self.now+=DAY
        with self.assertRaises(Denied): self.store.redeem(codes[1])
        self.assertEqual(self.store.inspect(t,b),end)
        self.now=end
        with self.assertRaises(Denied):self.store.inspect(t,b)

    def test_short_generation_caps_invite_and_revocation(self):
        _,codes=self.store.rotate(hours=1); self.now+=3600
        with self.assertRaises(Denied):self.store.redeem(codes[0])
        _,codes=self.store.rotate(hours=1); t,b,_=self.store.redeem(codes[0])
        self.assertEqual(self.store.revoke(),1)
        with self.assertRaises(Denied):self.store.inspect(t,b)
        with self.assertRaises(Denied):self.store.redeem(codes[1])

    def test_restart_and_individual_revocation(self):
        _,codes=self.store.rotate(hours=72);t,b,_=self.store.redeem(codes[0])
        t2,b2,_=self.store.redeem(codes[1])
        service=Store(self.path,lambda:self.now)
        service.inspect(t,b)
        self.assertEqual(service.revoke(service.status()["sessions"][0]["id"]),1)
        with self.assertRaises(Denied):service.inspect(t,b)
        service.inspect(t2,b2); service.inspect(t2,b2,logout=True)
        with self.assertRaises(Denied):service.inspect(t2,b2)
        with self.assertRaises(Denied):service.redeem(codes[0])

    def test_origin_guard(self):
        for origin in ("http://example.test","https://sample.invalid/","http://name@127.0.0.1",
                       "https://sample.invalid?query=1","https://sample.invalid:99999"):
            with self.assertRaises(ValueError):origin_check(origin)

    def test_secure_cookie_header(self):
        _,codes=self.store.rotate(hours=72);app=App(self.store,"https://stand.example")
        t,b,_=self.store.redeem(codes[0]); header=app.cookie(t,b)[1]
        for part in ("__Host-","; Path=/","; Secure","; HttpOnly","; SameSite=Strict"):
            self.assertIn(part,header)


class EntryPointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory();cls.addClassCleanup(cls.temp.cleanup)
        cls.db=str(Path(cls.temp.name)/"store.sqlite")
        # Ask the OS for an ephemeral port; no external endpoint is used.
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0)); port=sock.getsockname()[1]
        cls.origin="http://127.0.0.1:"+str(port)
        cls.cmd=[sys.executable,str(HERE/"server.py"),"--db",cls.db,"--origin",cls.origin]
        cls.srv=subprocess.Popen(cls.cmd+["serve","--port",str(port)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        def stop():
            cls.srv.terminate();cls.srv.communicate(timeout=5)
        cls.addClassCleanup(stop)
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            try:
                with urllib.request.urlopen(cls.origin,timeout=.25) as r:
                    if r.status==200:break
            except OSError:time.sleep(.03)
        else: raise RuntimeError("stand did not start")

    def setUp(self):
        result=subprocess.run(self.cmd+["rotate","--count","3","--hours","72"],check=True,capture_output=True,text=True)
        self.urls=[line for line in result.stdout.splitlines() if line.startswith(self.origin+"/#invite=")]
        self.assertEqual(len(self.urls),3)
        self.cookies=http.cookiejar.CookieJar()
        self.client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cookies))

    def call(self,path,body=None,token=None,method=None,origin=None,kind="application/json",client=None,extra=None):
        headers={"Origin":self.origin if origin is None else origin,**(extra or {})}
        if token:headers["Authorization"]="Bearer "+token
        data=None
        if body is not None:
            data=json.dumps(body).encode();headers["Content-Type"]=kind
        req=urllib.request.Request(self.origin+path,headers=headers,data=data,method=method)
        try:r=(client or self.client).open(req,timeout=10)
        except urllib.error.HTTPError as ex:r=ex
        with r:
            return r.status,r.read(),r.headers

    def redeem(self,i=0):
        return self.call("/api/invitations/redeem",{"invite":self.urls[i].split("=")[1]})

    def test_open_then_redeem_single_use_session_and_logout(self):
        url=self.urls[0]; code=url.split("=")[1]
        with self.client.open(url,timeout=3) as r:
            self.assertNotIn(code.encode(),r.read());self.assertEqual(r.headers["Cache-Control"],"no-store")
            self.assertEqual(r.headers["Referrer-Policy"],"no-referrer")
        self.assertEqual(self.call("/",method="HEAD")[0],200)
        self.assertEqual(self.call("/app.js")[0],200)
        self.assertEqual(self.call("/api/invitations/redeem")[0],405)
        self.assertEqual(self.call("/api/demo/patients")[0],401)
        s,b,h=self.redeem();self.assertEqual(s,201)
        session=json.loads(b)["session"]
        self.assertNotEqual(session,code);self.assertEqual(self.redeem()[0],401)
        self.assertEqual(self.call("/api/session",token=session)[0],200)
        self.assertEqual(self.call("/api/session")[0],401) # same browser, new tab: cookie alone
        self.assertEqual(self.call("/api/session",token=session,client=urllib.request.build_opener())[0],401)
        self.assertIn(b"demo-001",self.call("/api/demo/patients",token=session)[1])
        self.assertEqual(self.call("/api/logout",{},session)[0],200)
        self.assertEqual(self.call("/api/session",token=session)[0],401)

    def test_independent_sessions_in_one_cookie_jar(self):
        tokens=[json.loads(self.redeem(i)[1])["session"] for i in range(3)]
        self.assertEqual(len(set(tokens)),3)
        for t in tokens:self.assertEqual(self.call("/api/session",token=t)[0],200)
        self.call("/api/logout",{},tokens[0])
        self.assertEqual(self.call("/api/session",token=tokens[1])[0],200)

    def test_wrong_origin_rejected_without_consuming(self):
        path="/api/invitations/redeem";body={"invite":self.urls[0].split("=")[1]}
        for origin in ("", "null", "https://other.invalid"):
            self.assertEqual(self.call(path,body,origin=origin)[0],403)
        self.assertEqual(self.call(path,body,kind="text/plain")[0],415)
        self.assertEqual(self.call(path,body,extra={"Sec-Fetch-Site":"cross-site"})[0],403)
        self.assertEqual(self.call(path,body,extra={"Host":"wrong.test"})[0],400)
        self.assertEqual(self.call(path+"?x=1",body)[0],400)
        self.assertEqual(self.call(path,{"invite":"x"*1000})[0],413)
        self.assertEqual(self.call(path,body)[0],201)
        self.assertEqual(self.call("/admin")[0],404)

    def test_cli_status_and_revoke_flow(self):
        _,b,_=self.redeem(); t=json.loads(b)["session"]
        data=json.loads(subprocess.check_output(self.cmd+["status"]))
        self.assertNotIn(t,str(data))
        sid=data["sessions"][0]["id"]
        subprocess.run(self.cmd+["revoke","--session",str(sid)],check=True,capture_output=True)
        self.assertEqual(self.call("/api/session",token=t)[0],401)
        self.assertEqual(self.redeem(1)[0],201)
        subprocess.run(self.cmd+["revoke"],check=True,capture_output=True)
        self.assertEqual(self.redeem(2)[0],401)


if __name__=="__main__":
    unittest.main()
