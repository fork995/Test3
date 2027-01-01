#!/usr/bin/env python3
"""Isolated Test3 synthetic stand. All credentials originate here and only authenticate here."""
import argparse
from contextlib import contextmanager, closing
import hashlib
import hmac
from http import HTTPStatus
from http.cookies import SimpleCookie, CookieError
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import time
from urllib.parse import urlsplit
from wsgiref.simple_server import make_server, WSGIRequestHandler
import stand_data

BASE = Path(__file__).resolve().parent
DAY = 86400
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
DEMO = [{"id": "demo-001", "name": "Учебный пациент 01", "species": "кошка"},
        {"id": "demo-002", "name": "Учебный пациент 02", "species": "собака"}]
SCHEMA = """
CREATE TABLE IF NOT EXISTS generations(id INTEGER PRIMARY KEY, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON generations(revoked) WHERE revoked=0;
CREATE TABLE IF NOT EXISTS invites(id INTEGER PRIMARY KEY, gen INTEGER NOT NULL REFERENCES generations(id),
 digest TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY, gen INTEGER NOT NULL REFERENCES generations(id),
 invite INTEGER NOT NULL UNIQUE REFERENCES invites(id), digest TEXT NOT NULL UNIQUE,
 binding TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
"""


def digest(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def valid(token):
    return isinstance(token, str) and TOKEN.fullmatch(token) is not None


def new():
    return secrets.token_urlsafe(32)


class Denied(Exception):
    pass


class Store:
    def __init__(self, path, clock=time.time):
        self.path, self.clock = path, clock
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            db.executescript(stand_data.SCHEMA)

    def connect(self):
        db = sqlite3.connect(self.path, isolation_level=None, timeout=5)
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @contextmanager
    def write(self):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    def rotate(self, count=3, *, hours):
        if not (1 <= count <= 3 and 1 <= hours <= 24 * 30):
            raise ValueError("count: 1..3; lifetime hours: 1..720")
        with self.write() as db:
            now = int(self.clock())
            until = now + hours * 3600
            db.execute("UPDATE generations SET revoked=1 WHERE revoked=0")
            gid = db.execute("INSERT INTO generations(expires) VALUES(?)", (until,)).lastrowid
            db.execute("INSERT INTO stand_state VALUES(?,?)",
                       (gid, json.dumps(stand_data.fixture(now, until), ensure_ascii=False)))
            invites = []
            for _ in range(count):
                code = new()
                db.execute("INSERT INTO invites(gen,digest,expires) VALUES(?,?,?)",
                           (gid, digest(code), min(now+DAY, until)))
                invites.append(code)
            return gid, invites

    def redeem(self, code):
        if not valid(code):
            raise Denied()
        with self.write() as db:
            now = int(self.clock())
            row = db.execute("""SELECT i.id, g.id, g.expires FROM invites i JOIN generations g ON i.gen=g.id
               WHERE i.digest=? AND i.used=0 AND i.expires>? AND g.revoked=0 AND g.expires>?""",
                             (digest(code), now, now)).fetchone()
            if not row:
                raise Denied()
            iid, gid, expires = row
            session, binding = new(), new()
            db.execute("UPDATE invites SET used=1 WHERE id=?", (iid,))
            db.execute("INSERT INTO sessions(gen,invite,digest,binding) VALUES(?,?,?,?)",
                       (gid, iid, digest(session), digest(binding)))
            return session, binding, expires

    def inspect(self, token, binding, logout=False):
        manager = self.write() if logout else closing(self.connect())
        with manager as db:
            sid, _, expires = self.session(db, token, binding)
            if logout:
                db.execute("UPDATE sessions SET revoked=1 WHERE id=?", (sid,))
            return expires

    def session(self, db, token, binding):
        if not valid(token) or not valid(binding):
            raise Denied()
        row = db.execute("""SELECT s.id,s.binding,g.expires,g.id FROM sessions s JOIN generations g ON s.gen=g.id
            WHERE s.digest=? AND s.revoked=0 AND g.revoked=0 AND g.expires>?""",
                         (digest(token), int(self.clock()))).fetchone()
        if not row or not hmac.compare_digest(row[1], digest(binding)):
            raise Denied()
        return row[0], row[3], row[2]

    def revoke(self, sid=None):
        with self.write() as db:
            if sid is None:
                return db.execute("UPDATE generations SET revoked=1 WHERE revoked=0").rowcount
            return db.execute("UPDATE sessions SET revoked=1 WHERE id=? AND revoked=0", (sid,)).rowcount

    def status(self):
        with closing(self.connect()) as db:
            row = db.execute("SELECT id,expires,revoked FROM generations ORDER BY id DESC LIMIT 1").fetchone()
            if not row:
                return {"generation": None}
            gid, exp, revoked = row
            now = int(self.clock())
            invites = db.execute("SELECT id,used,expires FROM invites WHERE gen=? ORDER BY id", (gid,)).fetchall()
            sessions = db.execute("SELECT id,invite,revoked FROM sessions WHERE gen=? ORDER BY id", (gid,)).fetchall()
            return {"generation":gid, "expiresAt":exp, "active":not revoked and now<exp,
                    "invitations":[{"id":i, "state":"used" if u else "available" if not revoked and now<e else "inactive", "expiresAt":e} for i,u,e in invites],
                    "sessions":[{"id":s, "invitationId":i, "active":not (revoked or r) and now<exp} for s,i,r in sessions]}


def origin_check(origin):
    try:
        p = urlsplit(origin)
        port = p.port
        if p.username or p.password or not p.hostname or p.query or p.fragment or p.path or origin != f"{p.scheme}://{p.netloc}":
            raise ValueError
        if p.scheme != "https" and not (p.scheme=="http" and p.hostname in ("localhost","127.0.0.1","::1")):
            raise ValueError
        if port is not None and not 1<=port<=65535:
            raise ValueError
    except ValueError:
        raise ValueError("Use a canonical HTTPS origin without a trailing slash; HTTP is allowed only on loopback.") from None
    return p


class ApiError(Exception):
    def __init__(self, status):
        self.status = status


class App:
    def __init__(self, db, origin, dist=None):
        self.db = db
        p = origin_check(origin)
        self.origin, self.host, self.secure = origin,p.netloc,p.scheme=="https"
        self.assets = {"/":("text/html; charset=utf-8", (BASE/"web/index.html").read_bytes()),
                       "/app.js":("application/javascript; charset=utf-8", (BASE/"web/app.js").read_bytes())}
        self.stand = dist is not None
        if self.stand:
            dist = Path(dist).resolve(strict=True)
            index = (dist/"index.html").read_bytes()
            if b'name="clevervet-profile" content="stand"' not in index:
                raise ValueError("STAND_DIST must contain the isolated stand build")
            self.assets = {"/": ("text/html; charset=utf-8", index)}
            types = {".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml"}
            for entry in (dist/"assets").iterdir():
                if (entry.is_file() and entry.resolve().parent == dist/"assets" and
                        re.fullmatch(r"[a-zA-Z0-9_.-]+", entry.name) and entry.suffix in types):
                    self.assets["/assets/" + entry.name] = (types[entry.suffix], entry.read_bytes())

    def credentials(self, e):
        auth = e.get("HTTP_AUTHORIZATION", "")
        token = auth[7:] if auth.startswith("Bearer ") else ""
        if not valid(token):
            raise Denied()
        try:
            cookie = SimpleCookie(e.get("HTTP_COOKIE", "")).get(self.cname(token))
        except CookieError:
            raise Denied() from None
        return token, cookie.value if cookie else None

    def clinical(self, e, path, method, posted):
        if e.get("QUERY_STRING"):
            raise ApiError(400)
        resource, *args = path.removeprefix("/api/stand/").split("/")
        if method not in ("GET", "POST"):
            raise ApiError(405)
        args = [stand_data.identifier(arg) for arg in args]
        if method == "POST" and e.get("HTTP_ORIGIN") != self.origin:
            raise ApiError(403)
        proof = self.credentials(e)
        data = None
        if method == "POST":
            content_type = "image/jpeg" if resource == "photo" else "application/json"
            maximum = stand_data.MAX_PHOTO if resource == "photo" else 65536
            length = e.get("CONTENT_LENGTH", "")
            if not re.fullmatch(r"[0-9]{1,10}", length):
                raise ApiError(400)
            if int(length) > maximum:
                raise ApiError(413)
            if e.get("CONTENT_TYPE", "").split(";")[0] != content_type:
                raise ApiError(415)
            # Validate before reading a large body and repeat inside the write transaction.
            self.db.inspect(*proof)
            data = posted if posted is not None else e["wsgi.input"].read(int(length))
            if len(data) != int(length):
                raise ApiError(400)
        manager = self.db.write() if method == "POST" else closing(self.db.connect())
        with manager as db:
            if method == "GET":
                db.execute("BEGIN")
            _, generation, expires = self.db.session(db, *proof)
            if method == "GET" and resource == "photo" and len(args) == 1:
                photo = db.execute("SELECT content FROM stand_photos WHERE gen=? AND id=?",
                                   (generation, args[0])).fetchone()
                if not photo:
                    raise ApiError(404)
                return "image/jpeg", photo[0]
            rows = stand_data.state(db, generation, self.db.clock(), expires)
            try:
                if method == "GET":
                    payload = stand_data.read(rows, resource, args)
                elif resource == "photo" and len(args) == 1:
                    payload = stand_data.store_photo(db, generation, rows, args[0], data)
                elif resource == "change" and len(args) == 1:
                    stand_data.mutate(rows, args[0], json.loads(data))
                    payload = {"saved": True}
                else:
                    raise ApiError(404)
            except (KeyError, TypeError, ValueError, RecursionError):
                raise ApiError(400) from None
            if method == "POST":
                db.execute("INSERT OR REPLACE INTO stand_state VALUES(?,?)",
                           (generation, json.dumps(rows, ensure_ascii=False)))
            return "application/json; charset=utf-8", json.dumps(payload, ensure_ascii=False).encode()

    def cname(self, token):
        return ("__Host-" if self.secure else "") + "stand-" + digest(token)[:24]

    def cookie(self, token, value, expires=None, clear=False):
        return ("Set-Cookie", f"{self.cname(token)}={value}; Path=/; HttpOnly; SameSite=Strict" +
                ("; Secure" if self.secure else "") + ("; Max-Age=0" if clear else (f"; Max-Age={max(0,expires-int(self.db.clock()))}" if expires is not None else "")))

    def __call__(self, e, start_response):
        headers = [("Cache-Control", "no-store"), ("Referrer-Policy","no-referrer"),
          ("Content-Security-Policy","default-src 'none'; script-src 'self'; connect-src 'self'; "
           + ("style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " if self.stand else "")
           + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
          ("X-Frame-Options","DENY"),("X-Content-Type-Options","nosniff"),("Cross-Origin-Resource-Policy","same-origin")]
        typ = "application/json; charset=utf-8"
        try:
            method, path = e.get("REQUEST_METHOD",""),e.get("PATH_INFO","")
            length = e.get("CONTENT_LENGTH", "")
            posted = None
            if method == "POST" and re.fullmatch(r"[0-9]{1,4}", length) and int(length) <= 2048:
                posted = e["wsgi.input"].read(int(length))
            if e.get("HTTP_HOST","").lower()!=self.host.lower():
                raise ApiError(400)
            if e.get("HTTP_SEC_FETCH_SITE")=="cross-site" and path.startswith("/api/"):
                raise ApiError(403)
            if path in self.assets and method in ("GET","HEAD"):
                status=200
                typ, data=self.assets[path]
            elif self.stand and path.startswith("/api/stand/"):
                typ, data = self.clinical(e, path, method, posted)
                status = 200
            else:
                methods={"/api/invitations/redeem":"POST","/api/session":"GET","/api/demo/patients":"GET","/api/logout":"POST"}
                if path not in methods: raise ApiError(404)
                if method!=methods[path]:
                    headers.append(("Allow",methods[path]))
                    raise ApiError(405)
                if e.get("QUERY_STRING"): raise ApiError(400)
                if method=="POST":
                    if e.get("HTTP_ORIGIN")!=self.origin: raise ApiError(403)
                    if e.get("CONTENT_TYPE","").split(";")[0].strip().lower()!="application/json": raise ApiError(415)
                    length=e.get("CONTENT_LENGTH","")
                    if not re.fullmatch(r"[0-9]{1,10}",length): raise ApiError(400)
                    if int(length)>512: raise ApiError(413)
                    try:
                        body=json.loads(posted.decode("utf-8"))
                    except (UnicodeError, ValueError, RecursionError): raise ApiError(400) from None
                    if type(body) is not dict: raise ApiError(400)
                if path=="/api/invitations/redeem":
                    if set(body)!={"invite"}: raise ApiError(400)
                    token, binding, until=self.db.redeem(body["invite"])
                    headers.append(self.cookie(token,binding,expires=until))
                    status, payload=201,{"session":token,"expiresAt":until}
                else:
                    token, binding = self.credentials(e)
                    if path=="/api/logout" and body: raise ApiError(400)
                    until=self.db.inspect(token,binding,path=="/api/logout")
                    status=200
                    if path=="/api/logout":
                        headers.append(self.cookie(token,"",clear=True))
                        payload={"signedOut":True}
                    elif path=="/api/session":
                        payload={"scope":"synthetic-demo","expiresAt":until}
                        if self.stand:
                            payload["writeScope"] = stand_data.WARD
                    else:
                        payload={"patients":DEMO}
                data=json.dumps(payload,ensure_ascii=False).encode()
        except (ApiError,stand_data.StandError,Denied,sqlite3.Error) as err:
            status=err.status if isinstance(err,(ApiError,stand_data.StandError)) else 401 if isinstance(err,Denied) else 503
            data=json.dumps({"error":HTTPStatus(status).phrase}).encode()
        headers.extend([("Content-Type",typ),("Content-Length",str(len(data)))])
        start_response(f"{status} {HTTPStatus(status).phrase}",headers)
        return [] if e.get("REQUEST_METHOD")=="HEAD" else [data]


def create_app():
    """Factory for a local WSGI server behind TLS; never binds a public port itself."""
    path = Path(os.environ["STAND_DB"])
    origin = os.environ["STAND_ORIGIN"]
    origin_check(origin)
    if not path.is_absolute() or not path.parent.is_dir():
        raise ValueError("STAND_DB must be absolute in a pre-existing private directory")
    if os.name == "posix" and (path.parent.stat().st_mode & 0o077):
        raise ValueError("STAND_DB parent directory must be private (mode 0700)")
    return App(Store(str(path)), origin, os.environ.get("STAND_DIST"))


class Quiet(WSGIRequestHandler):
    timeout = 5

    def log_message(self, fmt, *args):
        pass  # do not print client paths, headers, or bodies


def main():
    os.umask(0o077)
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db",required=True,help="SQLite file in a private directory")
    ap.add_argument("--origin",required=True,help="Canonical public origin")
    sub=ap.add_subparsers(dest="cmd",required=True)
    turn=sub.add_parser("rotate",help="Revoke prior generation and issue new invitations")
    turn.add_argument("--count",type=int,choices=(1,2,3),default=3)
    turn.add_argument("--hours",type=int,required=True,help="Generation lifetime (1..720 h); links last at most 24 h")
    sub.add_parser("status",help="List public integer IDs and availability only")
    rev=sub.add_parser("revoke",help="Revoke all issued links and sessions or an individual session")
    rev.add_argument("--session",type=int)
    serve=sub.add_parser("serve",help="Local smoke server; binds only 127.0.0.1")
    serve.add_argument("--port",type=int,default=8086)
    serve.add_argument("--dist",type=Path,help="Directory from the React stand build")
    a=ap.parse_args()
    try: origin_check(a.origin)
    except ValueError as ex: ap.error(str(ex))
    store=Store(a.db)
    if a.cmd=="rotate":
        try: gid, codes=store.rotate(a.count,hours=a.hours)
        except ValueError as ex: ap.error(str(ex))
        print(f"Generation {gid}. These invitations are shown only once:")
        for code in codes: print(f"{a.origin}/#invite={code}")
    elif a.cmd=="status": print(json.dumps(store.status(),indent=2))
    elif a.cmd=="revoke": print("Revoked:",store.revoke(a.session))
    else:
        with make_server("127.0.0.1",a.port,App(store,a.origin,a.dist),handler_class=Quiet) as httpd:
            print("Local synthetic stand listening on 127.0.0.1:",httpd.server_port,flush=True)
            httpd.serve_forever()


if __name__=="__main__":
    main()
