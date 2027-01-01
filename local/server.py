"""Loopback-only static site with an independent, in-memory practice ward."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sqlite3
import sys
import threading
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "app" / "dist-local"
# Only the synthetic data model is shared. No invitation service or database.
sys.path.insert(0, str(ROOT / "stand" / "invite-service"))
import stand_data as data

TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml"}


class Practice:
    def __init__(self):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.executescript("CREATE TABLE generations(id INTEGER PRIMARY KEY);"
                              "INSERT INTO generations VALUES(1);" + data.SCHEMA)
        now = int(time.time())
        # A week of sample appointments. This is a data horizon, not a session lifetime.
        self.schedule_end = now + 7 * 86400
        with self.db:
            self.save(data.fixture(now, self.schedule_end))

    def save(self, rows):
        self.db.execute("INSERT OR REPLACE INTO stand_state VALUES(1,?)",
                        (json.dumps(rows, ensure_ascii=False, allow_nan=False),))

    def handle(self, parts, body):
        resource, *args = parts
        for key in args:
            data.identifier(key)
        with self.lock, self.db:
            if body is None and resource == "info" and not args:
                return {"writeScope": data.WARD}
            if body is None and resource == "photo" and len(args) == 1:
                photo = self.db.execute("SELECT content FROM stand_photos WHERE gen=1 AND id=?", args).fetchone()
                if not photo:
                    raise data.StandError(404)
                return photo[0]
            rows = data.state(self.db, 1, int(time.time()), self.schedule_end)
            if body is None:
                return data.read(rows, resource, args)
            if resource == "photo" and len(args) == 1:
                result = data.store_photo(self.db, 1, rows, args[0], body)
            elif resource == "change" and len(args) == 1:
                data.mutate(rows, args[0], json.loads(body))
                result = {"ok": True}
            else:
                raise data.StandError(404)
            self.save(rows)
            return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # URLs and headers are never logged.

    def reply(self, status, content=b"", mime="text/plain"):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def serve(self):
        host = "127.0.0.1:" + str(self.server.server_port)
        if self.headers.get_all("Host") != [host] or not self.path.startswith("/"):
            return self.reply(403)
        path = urlsplit(self.path).path
        if not path.startswith("/fixtures/"):
            if self.command == "POST":
                return self.reply(405)
            if path == "/panel-2.webm":
                movie = ROOT / "local" / "screens" / "panel-2.webm"
                if not movie.is_file() or movie.is_symlink():
                    return self.reply(404)
                return self.reply(200, movie.read_bytes(), "video/webm")
            if path in ("/", "/demo/", "/demo"):
                file = DIST / ("index.html" if path == "/" else "demo/index.html")
            elif re.fullmatch(r"/(?:demo/)?assets/[A-Za-z0-9._-]+\.(?:css|js|svg)", path):
                file = DIST / path[1:]
            else:
                return self.reply(404)
            if not file.resolve().is_relative_to(DIST.resolve()) or not file.is_file():
                return self.reply(404)
            return self.reply(200, file.read_bytes(), TYPES[file.suffix])

        origin = "http://" + host
        if (self.headers.get("X-Local-Fixture") != "1" or "Authorization" in self.headers
                or self.headers.get("Origin", origin) != origin
                or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"):
            return self.reply(403)
        parts = path.split("/")[2:]
        body = None
        if self.command == "POST":
            if self.headers.get("Origin") != origin or "Transfer-Encoding" in self.headers:
                return self.reply(403)
            photo = parts[0] == "photo"
            if self.headers.get_content_type() != ("image/jpeg" if photo else "application/json"):
                return self.reply(415)
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= (data.MAX_PHOTO if photo else 1024 * 1024):
                return self.reply(413)
            body = self.rfile.read(size)
        value = self.server.practice.handle(parts, body)
        if isinstance(value, bytes):
            return self.reply(200, value, "image/jpeg")
        self.reply(200, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self):
        try:
            self.serve()
        except data.StandError as exc:
            self.reply(exc.status)
        except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError, RecursionError):
            self.reply(400)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    do_POST = do_HEAD = do_GET


class LocalServer(ThreadingHTTPServer):
    allow_reuse_address = False

    def __init__(self, port=8090):
        if not all((DIST / name).is_file() for name in ("index.html", "demo/index.html")):
            raise SystemExit("Missing local build. Run npm run build:local in app first.")
        super().__init__(("127.0.0.1", port), Handler)
        self.practice = Practice()

    def server_close(self):
        super().server_close()
        if hasattr(self, "practice"):
            with self.practice.lock:
                self.practice.db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8090)
    with LocalServer(parser.parse_args().port) as server:
        print(f"CleverVet Mobile: http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
