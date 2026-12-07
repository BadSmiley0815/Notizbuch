"""Nachbildung der DSM-Anmeldung für Tests (SYNO.API.Auth). Benutzer: roman/Geheim!1, flo/Flo!2345, eve/Eve!2345"""
import json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
USERS = {"roman": "Geheim!1", "flo": "Flo!2345", "eve": "Eve!2345"}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        q = urllib.parse.parse_qs(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode())
        g = lambda k: (q.get(k) or [""])[0]
        if g("method") == "logout":
            res = {"success": True}
        elif USERS.get(g("account").lower()) == g("passwd"):
            res = {"success": True, "data": {"sid": "x"}}
        else:
            res = {"success": False, "error": {"code": 400}}
        b = json.dumps(res).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 5999), H).serve_forever()
