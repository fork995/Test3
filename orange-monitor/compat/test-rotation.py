#!/usr/bin/env python3
"""Local synthetic-only Caddy config smoke. Run: python3 test-caddy-monitor.py /path/to/caddy"""
import http.client
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

base = pathlib.Path(__file__).resolve().parent
caddy = str(pathlib.Path(sys.argv[1]).resolve())
seen = []
marker = "SYNTHETIC_DO_NOT_LOG_THIS_20270101"

class FakeBackend(BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get("X-CleverVet-Monitor-IP")))
        self.send_response(403)
        self.send_header("Location", "https://example.invalid/" + marker)
        self.send_header("Set-Cookie", "synthetic=" + marker)
        self.end_headers()
        self.wfile.write(marker.encode())

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.do_GET()

    def log_message(self, *_):
        pass

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

def get(port, host, path, method="GET"):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request(method, path, body=marker.encode() if method=="POST" else None, headers={"Host": host,
            "Authorization": "Bearer " + marker, "X-CleverVet-ID-Token": marker,
            "X-Patient-ID": marker, "Cookie": "secret=" + marker,
            "Referer": "https://example.invalid/" + marker, "User-Agent": marker,
            "X-CleverVet-Monitor-IP": "198.51.100.99", "X-Forwarded-For": "198.51.100.99"})
        res = conn.getresponse()
        res.read()
        return res.status
    finally:
        conn.close()

with tempfile.TemporaryDirectory(prefix="caddy-smoke-", dir=base) as temp:
    tmp = pathlib.Path(temp)
    backend = ThreadingHTTPServer(("127.0.0.1", 0), FakeBackend)
    thread = threading.Thread(target=backend.serve_forever, daemon=True)
    thread.start()
    p = free_port()
    logdir = tmp / "private"
    logdir.mkdir(mode=0o750)
    logdir.chmod(0o2750)
    logs = logdir / "access.json"
    logs.write_bytes(b" "* (2*1024*1024-20)+b"\n")
    logs.chmod(0o640)
    unused = free_port()
    snippet = (base / "Caddy-monitor-2.6.2.example").read_text().replace("/var/log/clevervet-monitor/caddy/access.json", str(logs))
    file = tmp / "Caddyfile"
    file.write_text("""{
    admin off
    auto_https off
    http_port PORT
    log default {
        exclude http.log.access http.log.error
    }
}
""".replace("PORT",str(p)) + snippet + f"""
http://vetbackend.space {{
    bind 127.0.0.1
    import clevervet_monitor_access
    @broken path /_failure/*
    reverse_proxy @broken 127.0.0.1:{unused}
    reverse_proxy 127.0.0.1:{backend.server_port} {{
        header_up X-CleverVet-Monitor-IP {{http.request.remote.host}}
    }}
}}
http://app.vetbackend.space {{
    bind 127.0.0.1
    import clevervet_monitor_access
    respond "synthetic" 200
}}
http://install.vetbackend.space {{
    bind 127.0.0.1
    respond "synthetic admin" 200
}}
""")
    env = {**os.environ, "XDG_DATA_HOME": str(tmp / "data"),
        "XDG_CONFIG_HOME": str(tmp / "config"), "XDG_CACHE_HOME": str(tmp / "cache")}
    subprocess.run([caddy, "validate", "--config", str(file), "--adapter", "caddyfile"], check=True, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    adapted = json.loads(subprocess.check_output([caddy, "adapt", "--config", str(file), "--adapter", "caddyfile"],
        env=env, stderr=subprocess.PIPE))
    with (tmp / "caddy-runtime.log").open("w+") as runtime:
        proc = subprocess.Popen([caddy, "run", "--config", str(file), "--adapter", "caddyfile"], env=env,
            stdout=runtime, stderr=runtime, umask=0o027)
        try:
            for i in range(40):
                try:
                    status = get(p, "install.vetbackend.space", "/")
                    if status == 200:
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("Caddy did not start")
            assert get(p, "vetbackend.space", "/api/auth/session?raw=" + marker) == 403
            assert get(p, "vetbackend.space", "/api/test/photo?raw=" + marker, "POST") == 403
            assert get(p, "app.vetbackend.space", "/" + marker + "?secret=" + marker) == 200
            assert get(p, "install.vetbackend.space", "/" + marker) == 200
            assert get(p, "vetbackend.space", "/_failure/" + marker) == 502
            get(p, "unknown.example", "/"+marker)
            time.sleep(.15)
            raw = logs.read_text()
            assert marker not in raw
            assert "198.51.100.99" not in raw
            rows = [json.loads(line) for line in raw.splitlines()]
            assert len(rows) == 4, rows
            assert [r["request"]["host"] for r in rows] == ["vetbackend.space", "vetbackend.space", "app.vetbackend.space", "vetbackend.space"]
            assert all("route" not in r for r in rows)
            assert [r["status"] for r in rows] == [403,403,200,502]
            assert all(set(r["request"]) <= {"remote_ip","proto","method","host"} for r in rows)
            assert logs.stat().st_mode & 0o777 == 0o640
            rotated=list(logdir.glob("access-*.json"))
            assert len(rotated)==1, rotated
            assert rotated[0].stat().st_mode & 0o777 == 0o640
            assert rotated[0].stat().st_gid==logdir.stat().st_gid==logs.stat().st_gid
            print("rotation: active + rotated file 0640, same group; directory 2750")
            print("file mode:",oct(logs.stat().st_mode & 0o777))
            runtime.seek(0)
            assert marker not in runtime.read()
            for row in rows:
                assert row["request"]["remote_ip"] == "127.0.0.1"
                assert not any(k in row["request"] for k in ("uri", "headers", "tls", "client_ip"))
                assert "resp_headers" not in row
                assert all(k in row for k in ("ts", "status", "size", "duration"))
                assert "bytes_read" not in row
            assert all(ip == "127.0.0.1" for _, ip in seen)
            print("Caddy config validate, both exact host access records, no admin/unknown-host log,")
            print("header overwrite, body/header/URL/response redaction, runtime log redaction and response bytes: PASS (4 records).")
            print("Missing bytes_read and route are expected for 2.6.2.")
        except Exception:
            runtime.seek(0)
            print(runtime.read(), file=sys.stderr)
            raise
        finally:
            proc.terminate()
            proc.wait(timeout=10)
            backend.shutdown()
