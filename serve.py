#!/usr/bin/env python3
"""Local server for Dromedraft.

- serves app/, plus the test pages from test/ (/test.html)
- binds to 127.0.0.1 only (localhost is a secure context, which the screen
  capture of the browser requires)
- sends Cache-Control: no-cache, so updates take effect at once
- ThreadingHTTPServer: parallel delivery (OCR engine and language data)
- moves to a free port when the default port is taken; if the same version
  already runs there, only the browser is opened
- security headers: Content-Security-Policy (hashes of the inline scripts are
  computed per request from the served HTML file), nosniff, Referrer-Policy,
  Permissions-Policy, Cross-Origin-Opener-Policy. The test pages
  (*test*.html, tools/) run without a CSP, which would block their inline
  modules.
- fixed MIME types (independent of the Windows registry), no directory
  listings, no hidden files

Start:  python3 serve.py [port] [--open]
        --open   opens the application in the default browser
"""
import base64
import functools
import hashlib
import http.server
import os
import posixpath
import re
import sys
import threading
import urllib.parse
import urllib.request
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(ROOT, 'app')
DEFAULT_PORT = 8017
PORT_RANGE = 10  # 8017..8026

# Explicit types: mimetypes would consult the Windows registry, where .js is
# sometimes text/plain (ES modules then refuse to load).
MIME_TYPES = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    # tessdata/*.traineddata.gz is fetched and inflated by Tesseract itself:
    # no Content-Encoding, or the browser would inflate it a second time.
    '.gz': 'application/octet-stream', '.traineddata': 'application/octet-stream',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.xml': 'application/xml', '.drawio': 'application/xml', '.pdf': 'application/pdf',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
}


# ---------------------------------------------------------------------------
# Security policy (also used by build_release.py --csp)
# ---------------------------------------------------------------------------

_SCRIPT_RE = re.compile(r'<script\b([^>]*)>(.*?)</script\b[^>]*>', re.S | re.I)


def inline_script_hashes(html):
    """CSP hash sources for every inline <script> element. The HTML parser
    normalizes CR/LF before the browser hashes, so this does too."""
    hashes = []
    for match in _SCRIPT_RE.finditer(re.sub(r'<!--.*?--!?>', '', html, flags=re.S)):
        if re.search(r'\bsrc\s*=', match.group(1), re.I):
            continue
        body = match.group(2).replace('\r\n', '\n').replace('\r', '\n')
        digest = base64.b64encode(hashlib.sha256(body.encode('utf-8')).digest()).decode('ascii')
        source = f"'sha256-{digest}'"
        if source not in hashes:
            hashes.append(source)
    return hashes


def inline_event_handlers(html):
    """(line, attribute) of inline on*= handlers. A hash-based CSP blocks them
    (they would need 'unsafe-hashes'); they only fire if their event does."""
    # blank script bodies (keep the tags: their attributes count too)
    stripped = _SCRIPT_RE.sub(lambda m: '<script' + m.group(1) + '>' + '\n' * m.group(2).count('\n') + '</script>', html)
    found = []
    for tag in re.finditer(r'<[a-zA-Z][^>]*>', stripped):
        for attr in re.finditer(r'\s(on[a-z]+)\s*=', tag.group(0)):
            found.append((stripped.count('\n', 0, tag.start()) + 1, attr.group(1)))
    return found


def content_security_policy(html):
    """CSP for a document with the given HTML."""
    return '; '.join([
        "default-src 'self'",
        # 'wasm-unsafe-eval': the Tesseract worker compiles its WASM core
        "script-src " + ' '.join(["'self'", "'wasm-unsafe-eval'", *inline_script_hashes(html)]),
        # style attributes (inline SVG, generated markup) need 'unsafe-inline'
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        # data: the Tesseract core fetches its embedded WASM from a data: URL;
        # blob: reading back the app's own exports (object URLs)
        "connect-src 'self' data: blob:",
        "worker-src 'self'",
        # no page is embedded; draw.io opens in a window of its own
        "frame-src 'none'",
        # data: fonts inside imported HTML (sandboxed srcdoc inherits this policy)
        "font-src 'self' data:",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'self'",
    ])


def permissions_policy():
    return ', '.join([
        'display-capture=(self)', 'clipboard-read=(self)', 'clipboard-write=(self)',
        'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()',
    ])


def security_headers(csp=None):
    headers = [
        ('X-Content-Type-Options', 'nosniff'),
        ('Referrer-Policy', 'no-referrer'),
        ('Permissions-Policy', permissions_policy()),
        # allow-popups: the draw.io window reports back when it is ready for the
        # diagram (js/drawio.js). Plain same-origin would cut that connection.
        ('Cross-Origin-Opener-Policy', 'same-origin-allow-popups'),
    ]
    if csp:
        headers.append(('Content-Security-Policy', csp))
    return headers


def is_test_page(url_path):
    """Test and probe pages keep their inline modules runnable (no CSP)."""
    path = url_path.lstrip('/')
    return path.startswith(('tools/', 'test/')) or bool(re.search(r'(^|/)[^/]*test[^/]*\.html?$', path))


_CSP_CACHE = {}


def csp_for_file(path):
    """CSP for an HTML file on disk, recomputed whenever the file changes."""
    try:
        stamp = os.stat(path).st_mtime_ns
    except OSError:
        return None
    cached = _CSP_CACHE.get(path)
    if cached and cached[0] == stamp:
        return cached[1]
    with open(path, encoding='utf-8', errors='replace') as handle:
        csp = content_security_policy(handle.read())
    _CSP_CACHE[path] = (stamp, csp)
    return csp


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = MIME_TYPES

    def guess_type(self, path):
        return MIME_TYPES.get(posixpath.splitext(path)[1].lower(), 'application/octet-stream')

    def translate_path(self, path):
        """app/ is the root of the site. What it does not have comes from
        test/ (/test.html) or from the project folder (/tools/..., /test/...)."""
        target = super().translate_path(path)
        if not os.path.exists(target):
            name = os.path.relpath(target, APP)
            for folder in (os.path.join(ROOT, 'test'), ROOT):
                if os.path.isfile(os.path.join(folder, name)):
                    return os.path.join(folder, name)
        return target

    def send_head(self):
        url_path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        self._url_path = url_path
        # hidden files and folders (.git, .DS_Store) are never served
        if any(part.startswith('.') for part in url_path.split('/') if part):
            self.send_error(404, 'File not found')
            return None
        return super().send_head()

    def list_directory(self, path):
        self.send_error(404, 'File not found')
        return None

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        url_path = getattr(self, '_url_path', None)
        if url_path is not None:
            csp = None
            if not is_test_page(url_path):
                target = self.translate_path(self.path)
                if os.path.isdir(target):
                    target = os.path.join(target, 'index.html')
                # HTML documents get their own hashes; every other response
                # (worker and service worker scripts included) the app policy
                html = target if target.endswith(('.html', '.htm')) else os.path.join(APP, 'index.html')
                csp = csp_for_file(html)
            for name, value in security_headers(csp):
                self.send_header(name, value)
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # keep the console quiet


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128  # many parallel module/OCR requests per page load

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError)):
            return  # client went away (reload, closed tab)
        super().handle_error(request, client_address)


def own_version():
    try:
        with open(os.path.join(APP, 'VERSION'), encoding='utf-8') as file:
            return file.read().strip()
    except OSError:
        return ''


def running_version(port):
    """Version of the Dromedraft instance on this port, None for anything else."""
    def read(name, size):
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/{name}', timeout=1.5) as res:
            return res.read(size).decode('utf-8', 'replace')
    try:
        if 'Dromedraft' not in read('index.html', 4096):
            return None
        return read('VERSION', 40).strip()
    except Exception:
        return None


def main():
    args = [a for a in sys.argv[1:]]
    open_browser = '--open' in args
    args = [a for a in args if a != '--open']
    port = int(args[0]) if args else DEFAULT_PORT

    handler = functools.partial(Handler, directory=APP)
    server = None
    for candidate in range(port, port + PORT_RANGE):
        try:
            server = Server(('127.0.0.1', candidate), handler)
            port = candidate
            break
        except OSError:
            other = running_version(candidate)
            if other is not None and other == own_version():
                url = f'http://localhost:{candidate}'
                print(f'Dromedraft is already running: {url}')
                if open_browser:
                    webbrowser.open(url)
                return
            if other:
                print(f'Dromedraft {other} runs on port {candidate}, this version uses another port.')
            continue
    if server is None:
        print(f'No free port found in the range {port}..{port + PORT_RANGE - 1}.')
        sys.exit(1)

    url = f'http://localhost:{port}'
    print(f'Dromedraft {own_version()} is running: {url}', flush=True)
    print('Keep this window open, stop it with Ctrl+C.', flush=True)
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
