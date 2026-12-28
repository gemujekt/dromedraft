#!/usr/bin/env python3
"""Serves a folder like GitHub Pages does, to test the website before it goes
online: below a path, without own headers, with ten minutes of browser cache.

    python3 tools/build_web.py
    python3 tools/static-site.py dist-web/website 8020 /dromedraft/
"""
import functools
import http.server
import sys

TYPES = {'.js': 'application/javascript; charset=utf-8', '.gz': 'application/gzip', '.svg': 'image/svg+xml',
         '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8'}


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128  # the browser loads many modules at once


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    prefix = '/'
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **TYPES}

    def translate_path(self, path):
        clean = path.split('?')[0].split('#')[0]
        if not clean.startswith(self.prefix):
            return '/nonexistent'
        return super().translate_path('/' + clean[len(self.prefix):])

    def end_headers(self):
        self.send_header('Cache-Control', 'max-age=600')
        self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    folder, port = sys.argv[1], int(sys.argv[2])
    Handler.prefix = '/' + sys.argv[3].strip('/') + '/' if len(sys.argv) > 3 and sys.argv[3].strip('/') else '/'
    server = Server(('127.0.0.1', port), functools.partial(Handler, directory=folder))
    print(f'http://localhost:{port}{Handler.prefix}', flush=True)
    server.serve_forever()
