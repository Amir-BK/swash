"""Serves the built site (dist/) on this machine only: python tools/serve-dist.py [port]. Default port 5180.
Python's own http.server may send .mjs and .wasm with types a browser refuses, hence the map."""
import http.server, os, sys
ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'dist')
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5180
class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript', '.mjs': 'text/javascript', '.glsl': 'text/plain', '.wasm': 'application/wasm',
        '.dat': 'application/octet-stream', '.ktx2': 'application/octet-stream'}
    def __init__(self, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store'); super().end_headers()
    def log_message(self, *a): pass
if not os.path.isfile(os.path.join(ROOT, 'index.html')): sys.exit('No build in dist/: run .\\Dev-Container.ps1 npx vite build --configLoader native')
print('http://127.0.0.1:%d/' % PORT, flush=True)
http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
