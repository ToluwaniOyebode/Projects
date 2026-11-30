"""Standard-library HTTP server: JSON API plus the static analyst dashboard."""

import argparse
import json
import mimetypes
import re
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .service import Problem, Service

STATIC = Path(__file__).resolve().parent.parent / "static"
MAX_BODY = 64 * 1024


def build_routes(svc):
    def q1(query, key, default=None):
        return query.get(key, [default])[0] or default

    def limit(query):
        try:
            return max(1, min(1000, int(q1(query, "limit", "200"))))
        except ValueError:
            raise Problem("limit must be an integer")

    return [
        ("GET", r"/api/health", lambda m, q, b: {"ok": True}),
        ("GET", r"/api/summary", lambda m, q, b: svc.summary()),
        ("GET", r"/api/alerts", lambda m, q, b: svc.list_alerts(
            q1(q, "status"), q1(q, "detector"), q1(q, "q"), q1(q, "sort", "risk"), limit(q))),
        ("GET", r"/api/alerts\.csv", lambda m, q, b: ("text/csv", svc.export_csv())),
        ("GET", r"/api/alerts/(\d+)", lambda m, q, b: svc.get_alert(int(m[1]))),
        ("POST", r"/api/alerts/(\d+)/transition", lambda m, q, b: svc.transition(
            int(m[1]), b.get("to"), b.get("analyst"), b.get("note", ""))),
        ("POST", r"/api/alerts/(\d+)/notes", lambda m, q, b: svc.add_note(
            int(m[1]), b.get("analyst"), b.get("body"))),
        ("POST", r"/api/surveillance/run", lambda m, q, b: svc.run_surveillance(b.get("analyst", "analyst"))),
        ("GET", r"/api/model", lambda m, q, b: svc.model_info()),
        ("POST", r"/api/model/train", lambda m, q, b: svc.train_model(b.get("analyst", "analyst"))),
        ("GET", r"/api/audit", lambda m, q, b: svc.audit_log(limit(q))),
        ("GET", r"/api/audit/verify", lambda m, q, b: svc.verify_audit()),
        ("POST", r"/api/demo/reset", lambda m, q, b: svc.reset(seed=_seed(b.get("seed", 7)))),
    ]


def _seed(value):
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 1_000_000:
        raise Problem("seed must be an integer between 0 and 1000000")
    return value


def make_server(svc, host="127.0.0.1", port=8110):
    routes = [(meth, re.compile(pat + "$"), fn) for meth, pat, fn in build_routes(svc)]

    class Handler(BaseHTTPRequestHandler):
        server_version = "MarketSentry/1.0"

        def log_message(self, *args):
            pass

        def _send(self, status, body, ctype="application/json; charset=utf-8", extra=None):
            data = body if isinstance(body, bytes) else body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def _json(self, status, obj):
            self._send(status, json.dumps(obj))

        def _dispatch(self, method):
            url = urlsplit(self.path)
            if not url.path.startswith("/api/"):
                return self._static(url.path) if method == "GET" else self._json(405, {"error": "Method not allowed"})
            body = {}
            if method == "POST":
                length = int(self.headers.get("Content-Length") or 0)
                if length > MAX_BODY:
                    return self._json(413, {"error": "Request body too large"})
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw or b"{}")
                    if not isinstance(body, dict):
                        raise ValueError
                except ValueError:
                    return self._json(400, {"error": "Body must be a JSON object"})
            for meth, pattern, fn in routes:
                m = pattern.match(url.path)
                if m and meth == method:
                    try:
                        result = fn(m, parse_qs(url.query), body)
                    except Problem as e:
                        return self._json(e.status, {"error": str(e)})
                    except Exception:
                        traceback.print_exc()
                        return self._json(500, {"error": "Internal error"})
                    if isinstance(result, tuple):
                        return self._send(200, result[1], result[0] + "; charset=utf-8",
                                          {"Content-Disposition": 'attachment; filename="alerts.csv"'})
                    return self._json(201 if method == "POST" and "reset" not in url.path else 200, result)
            self._json(404, {"error": "Not found"})

        def _static(self, path):
            target = (STATIC / ("index.html" if path in ("", "/") else path.lstrip("/"))).resolve()
            if STATIC not in target.parents or not target.is_file():
                return self._json(404, {"error": "Not found"})
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            self._send(200, target.read_bytes(), ctype)

        def do_GET(self):
            self._dispatch("GET")

        def do_POST(self):
            self._dispatch("POST")

    return ThreadingHTTPServer((host, port), Handler)


def main(argv=None):
    p = argparse.ArgumentParser(description="MarketSentry trade surveillance")
    p.add_argument("--port", type=int, default=8110)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--db", default=str(Path(__file__).resolve().parent.parent / "marketsentry.sqlite3"))
    p.add_argument("--reset", action="store_true", help="regenerate demo data on start")
    args = p.parse_args(argv)
    svc = Service(args.db)
    if args.reset or not svc.days():
        print("Generating demo market and running surveillance...")
        svc.reset()
    server = make_server(svc, args.host, args.port)
    print(f"MarketSentry running at http://{args.host}:{server.server_address[1]}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
