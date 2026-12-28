#!/usr/bin/env python3
"""Release tool for Dromedraft. VERSION is the only source of the version.

  python3 tools/build_release.py --check
      Check consistency: import graph and single-file build, sw.js block (CORE,
      OCR files, CACHE with content hash), versions in index.html,
      anleitung.html and CHANGELOG.md. Exit code 1 on a deviation.
  python3 tools/build_release.py --sync
      Generate the block between the GENERATED:CORE markers in sw.js again.
  python3 tools/build_release.py --bump X.Y.Z
      Set VERSION and all places that name it, add a section to CHANGELOG.md, --sync.
  python3 tools/build_release.py --csp [--headers]
      Print the Content-Security-Policy for production with the current script
      hashes (--headers: all security headers as "Name: value").
  python3 tools/build_release.py [--verify] [--out FOLDER] [--no-smoke] [--force]
      Build the server, single-file and web packages (default: dist/). The
      single file is checked with tools/smoke-single.mjs (if Chrome and
      Node 22+ are available); --verify also starts the packaged server on a
      free port, runs all headless suites and the CSP probe, uses all three
      packages from start to end and writes the results to RELEASE.json.
      Versions that were already built are only replaced with --force.
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'app'
sys.path[:0] = [str(ROOT / 'tools'), str(ROOT)]
import build_english as english  # noqa: E402  (English manual and interface texts)
import build_single as single  # noqa: E402  (module graph, assets, OCR runtime)
import build_web as web  # noqa: E402  (upload folder for a website)
import serve  # noqa: E402  (security policy)

DIST = ROOT / 'dist'
SW = APP / 'sw.js'
GEN_START = '/* GENERATED:CORE:START */'
GEN_END = '/* GENERATED:CORE:END */'
TEXT_SUFFIXES = {'.js', '.mjs', '.html', '.css', '.json', '.svg', '.webmanifest', '.md', '.txt'}
DRAFT_MARKER = 'DRAFT'
CHANGELOG = 'CHANGELOG.md'
SEMVER = r'\d+\.\d+\.\d+'

# Server package. vendor/ is copied only as far as OCR needs it.
PACKAGE_FILES = [
    'README.md', 'CHANGELOG.md', *single.LICENSE_FILES, 'serve.py',
    'app/index.html', 'app/anleitung.html', 'app/manual.html', 'app/VERSION', 'app/manifest.webmanifest', 'app/sw.js',
    'app/dromedraft.config.example.json',
    'test/test.html', 'test/reference-test.html', 'test/accuracy-bench.html',
]
# Double-click starters: at the top of the package, out of the way in the repository.
STARTERS = ['Start Dromedraft.command', 'Start Dromedraft.bat']
PACKAGE_DIRS = ['app/assets', 'app/css', 'app/js']
OPTIONAL_PACKAGE_DIRS = ['deploy', 'docs']  # hosting configs and operations docs
PACKAGE_TOOLS = ['tools/headless-test.mjs', 'tools/cdp.mjs', 'tools/smoke-single.mjs', 'tools/csp-probe.mjs',
                 'tools/e2e.mjs', 'tools/accuracy-bench.mjs', 'tools/scenes.mjs', 'tools/scene-bench.mjs', 'tools/reference-images.mjs',
                 'tools/static-site.py', 'tools/build_single.py', 'tools/build_english.py', 'tools/build_web.py',
                 'tools/build_release.py']
PACKAGE_LOGOS = ['docs/brand/mark-light.svg', 'docs/brand/mark-dark.svg', 'docs/brand/og-image.png']  # README.md, build_web.py
PACKAGE_FIXTURES = 'test/fixtures/references'
PACKAGE_ACCURACY = 'test/accuracy'  # scenes with known content for the accuracy tools
# Deliberately not shipped (only listed so --check can flag unknown entries).
NOT_PACKAGED = {'dist', 'dist-html', 'dist-web', 'build', 'tools/scratch', 'tools/readme-images.mjs', 'tools/manual-images.mjs',
                'tools/readme-animations.mjs', 'tools/frames-to-gif.py',
                'tools/recognition-steps.mjs', 'docs/brand',
                'tools/start', '__pycache__', 'tools/__pycache__', 'app/dromedraft.config.json'}
HTML_PACKAGE_FILES = ['dromedraft.html', 'anleitung.html', 'manual.html', 'README.txt', *single.LICENSE_FILES]

CHROME_CANDIDATES = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
    r'C:\Program Files\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
]


class ReleaseError(Exception):
    pass


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def read_keep(path: Path) -> tuple[str, str]:
    """Text with '\\n' line endings plus the file's own line ending."""
    raw = path.read_text(encoding='utf-8', errors='strict') if path.exists() else ''
    with path.open(encoding='utf-8', newline='') as handle:
        eol = '\r\n' if '\r\n' in handle.read() else '\n'
    return raw, eol


def write_keep(path: Path, text: str, eol: str = '\n') -> None:
    with path.open('w', encoding='utf-8', newline='') as handle:
        handle.write(text.replace('\n', eol))


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def rel_file(asset: str) -> str:
    """'./js/app.js' -> 'js/app.js'; './' -> 'index.html'."""
    path = asset[2:] if asset.startswith('./') else asset
    return path or 'index.html'


def mb(size: int) -> str:
    return f'{size / 1_000_000:.1f} MB'


def release_notes(version: str) -> str | None:
    """Section of CHANGELOG.md for a version, heading '## X.Y.Z (YYYY-MM-DD)'."""
    text = (ROOT / CHANGELOG).read_text(encoding='utf-8')
    match = re.search(rf'^## {re.escape(version)} \(\d{{4}}-\d{{2}}-\d{{2}}\)\n.*?(?=^## |\Z)', text, re.S | re.M)
    return match.group(0) if match else None


# ---------------------------------------------------------------------------
# Service worker block (derived from the import graph)
# ---------------------------------------------------------------------------

def app_shell() -> dict:
    order, modules = single.module_graph()
    static = [path for path in single.static_assets() if path != 'index.html']
    # js/app.js links the manual of the chosen language.
    static.insert(static.index('anleitung.html') + 1, 'manual.html')
    ocr = single.ocr_runtime()
    return {
        'order': order,
        'unbundled': [m for m in single.all_module_ids() if m not in modules],
        'core': ['./', './index.html'] + [f'./{path}' for path in static]
                + sorted(f'./js/{module_id}.js' for module_id in order),
        'ocr': [f'./{path}' for path in [ocr['engine'], ocr['worker'], ocr['core'], *ocr['langs']]],
        'ocr_on_demand': [f'./{ocr["core_fallback"]}'],
    }


def content_hash(assets: list[str]) -> str:
    """Short hash over names and contents (text normalized to LF, so Windows
    checkouts produce the same value)."""
    digest = hashlib.sha256()
    for rel in sorted({rel_file(asset) for asset in assets}):
        data = (APP / rel).read_bytes()
        if Path(rel).suffix in TEXT_SUFFIXES:
            data = data.replace(b'\r\n', b'\n')
        digest.update(rel.encode('utf-8') + b'\0' + data + b'\0')
    return digest.hexdigest()[:10]


def sw_block(version: str, shell: dict) -> str:
    cache = f"dromedraft-v{version}-{content_hash(shell['core'] + shell['ocr'] + shell['ocr_on_demand'])}"

    def array(name: str, items: list[str]) -> str:
        return f'const {name} = [\n' + ',\n'.join(f"  '{item}'" for item in items) + '\n];'

    return '\n'.join([
        GEN_START,
        f"const CACHE = '{cache}';",
        array('CORE', shell['core']),
        '// precached; the runtime js/ocr.js requests (LSTM engine, SIMD core)',
        array('OPTIONAL_OCR', shell['ocr']),
        '// core for browsers without WebAssembly SIMD: cached when first used',
        array('OCR_ON_DEMAND', shell['ocr_on_demand']),
        GEN_END,
    ])


def current_sw_block(text: str) -> str | None:
    start, end = text.find(GEN_START), text.find(GEN_END)
    if start < 0 or end < start:
        return None
    return text[start:end + len(GEN_END)]


def parse_block(block: str) -> dict:
    result = {}
    for name in ['CORE', 'OPTIONAL_OCR', 'OCR_ON_DEMAND']:
        match = re.search(r'const %s = \[(.*?)\];' % name, block, re.S)
        result[name] = re.findall(r"'([^']+)'", match.group(1)) if match else None
    cache = re.search(r"const CACHE = '([^']+)';", block)
    result['CACHE'] = cache.group(1) if cache else None
    return result


def sync(quiet: bool = False) -> bool:
    """Rewrite the generated sw.js block. Returns True if sw.js changed."""
    text, eol = read_keep(SW)
    old = current_sw_block(text)
    if old is None:
        raise ReleaseError(f'sw.js: markers {GEN_START} / {GEN_END} are missing')
    new = sw_block(single.read_version(), app_shell())
    if new == old:
        if not quiet:
            print('sw.js is up to date.')
        return False
    write_keep(SW, text.replace(old, new), eol)
    if not quiet:
        print(f"sw.js updated: {parse_block(new)['CACHE']}")
    return True


# ---------------------------------------------------------------------------
# Consistency check
# ---------------------------------------------------------------------------

# Only explicit version sites, no mentions in running text.
ANLEITUNG_PATTERNS = [
    r'(<meta name="version" content=")(%s)(")' % SEMVER,
    r'(class="ver">\s*Version\s+)(%s)(\s*<)' % SEMVER,
    r'(Dromedraft\s+)(%s)(,\s*(?:Handbuch|manual))' % SEMVER,
]
# Package names in the technical documentation.
CACHE_BUSTER = r'(js/app\.js\?v=)([^"\'&#\s]+)'


def unclassified_entries() -> list[str]:
    known = {*PACKAGE_FILES, *STARTERS, *PACKAGE_DIRS, *OPTIONAL_PACKAGE_DIRS, *PACKAGE_TOOLS, *NOT_PACKAGED,
             'app', 'app/vendor', 'tools', 'test', PACKAGE_ACCURACY, 'test/fixtures', 'RELEASE.json'}
    entries = sorted(os.listdir(ROOT))
    for folder in ['app', 'test', 'tools']:
        entries += [f'{folder}/{entry}' for entry in sorted(os.listdir(ROOT / folder))]
    return [entry for entry in entries if entry not in known and not entry.split('/')[-1].startswith('.')]


def starter(name: str) -> Path:
    """tools/start/ in the repository, the top folder in an unpacked package."""
    path = ROOT / 'tools/start' / name
    return path if path.is_file() else ROOT / name


def version_key(version: str) -> tuple:
    return tuple(int(part) for part in re.findall(r'\d+', version)[:3])


def run_checks(strict: bool = False) -> tuple[list[str], list[str], list[str]]:
    """Returns (ok, errors, warnings) message lists. strict (release build):
    documents must name exactly VERSION, not a later one."""
    ok, errors, warnings = [], [], []
    try:
        version = single.read_version()
        ok.append(f'VERSION {version}')
    except single.BuildError as error:
        return ok, [str(error)], warnings

    bat = starter('Start Dromedraft.bat').read_bytes()
    if bat.count(b'\n') != bat.count(b'\r\n'):
        errors.append('Start Dromedraft.bat: line endings have to be CRLF')

    shell = None
    try:
        shell = app_shell()
        extra = f" (not bundled: {', '.join(shell['unbundled'])})" if shell['unbundled'] else ''
        ok.append(f"Import graph: {len(shell['order'])} modules from js/app.js{extra}")
    except single.BuildError as error:
        errors.append(f'Import graph/OCR: {error}')

    try:
        with tempfile.TemporaryDirectory() as tmp:
            path = single.build(out_dir=tmp, quiet=True)
            ok.append(f'Single file can be built ({mb(os.path.getsize(path))})')
    except single.BuildError as error:
        errors.append(f'Single file: {error}')

    # sw.js generated block
    sw_text = SW.read_text(encoding='utf-8')
    block = current_sw_block(sw_text)
    if block is None:
        errors.append(f'sw.js: markers {GEN_START} / {GEN_END} are missing')
    elif shell:
        actual, expected = parse_block(block), parse_block(sw_block(version, shell))
        drift = []
        for name, label in [('CORE', 'CORE'), ('OPTIONAL_OCR', 'OCR'), ('OCR_ON_DEMAND', 'OCR on demand')]:
            have, want = set(actual[name] or []), set(expected[name])
            if want - have:
                drift.append(f"{label} is missing: {', '.join(sorted(want - have))}")
            if have - want:
                drift.append(f"{label} has extra entries: {', '.join(sorted(have - want))}")
        if actual['CACHE'] != expected['CACHE']:
            drift.append(f"CACHE {actual['CACHE']} instead of {expected['CACHE']}")
        if drift:
            errors.append('sw.js is out of date (python3 tools/build_release.py --sync): ' + '; '.join(drift))
        else:
            ok.append(f"sw.js: CORE {len(actual['CORE'])} files, OCR {len(actual['OPTIONAL_OCR'])}"
                      f" + {len(actual['OCR_ON_DEMAND'])} on demand, CACHE {actual['CACHE']}")
        if 'OCR_ON_DEMAND.includes(asset)' not in sw_text:
            errors.append('sw.js: the fetch handler does not consider OCR_ON_DEMAND')
        missing = [rel_file(a) for a in expected['CORE'] + expected['OPTIONAL_OCR'] + expected['OCR_ON_DEMAND']
                   if not (APP / rel_file(a)).is_file()]
        if missing:
            errors.append(f"Offline files are missing: {', '.join(missing)}")

    # versions
    index_html = (APP / 'index.html').read_text(encoding='utf-8')
    buster = re.search(CACHE_BUSTER, index_html)
    if not buster:
        errors.append('index.html: cache buster js/app.js?v=... is missing')
    elif buster.group(2) != version and not buster.group(2).startswith(version + '-'):
        errors.append(f'index.html: cache buster v={buster.group(2)} does not match VERSION {version}')
    else:
        ok.append(f'index.html: cache buster v={buster.group(2)}')
    # The manuals also open on their own, so they carry the app icon as data.
    icon = 'data:image/svg+xml;base64,' + base64.b64encode((APP / 'assets/dromedraft.svg').read_bytes()).decode()
    for name in ('anleitung.html', 'manual.html'):
        if f'<link rel="icon" href="{icon}"' not in (APP / name).read_text(encoding='utf-8'):
            errors.append(f'{name}: the icon differs from assets/dromedraft.svg')
    for name, patterns in [('anleitung.html', ANLEITUNG_PATTERNS)]:
        text = (APP / name).read_text(encoding='utf-8')
        found = [m.group(2) for pattern in patterns for m in re.finditer(pattern, text)]
        behind = sorted({v for v in found if version_key(v) < version_key(version)})
        ahead = sorted({v for v in found if version_key(v) > version_key(version)})
        if not found:
            warnings.append(f'{name}: no version found with a known pattern')
        elif behind:
            errors.append(f"{name}: version {', '.join(behind)} instead of {version}")
        elif ahead:
            # prepared for the next release; the release build insists on equality
            (errors if strict else warnings).append(
                f"{name}: already names {', '.join(ahead)} (VERSION {version}; --bump makes it consistent)")
        else:
            ok.append(f'{name}: version {version} ({len(found)} places)')
    language = english.interface_problems() + english.manual_problems()
    if language:
        errors += language
    else:
        ok.append('English edition: interface and manual.html complete')
    notes = release_notes(version)
    if notes is None:
        errors.append(f'{CHANGELOG}: section "## {version} (YYYY-MM-DD)" is missing')
    elif DRAFT_MARKER in notes:
        warnings.append(f'{CHANGELOG}: section {version} is still a {DRAFT_MARKER} (the release build stops)')
    else:
        ok.append(f'{CHANGELOG}: section {version} found')
    missing_top = [name for name in PACKAGE_FILES + PACKAGE_DIRS + PACKAGE_TOOLS if not (ROOT / name).exists()]
    missing_top += [name for name in STARTERS if not starter(name).is_file()]
    if missing_top:
        errors.append(f"Package files are missing: {', '.join(missing_top)}")
    for line, attribute in serve.inline_event_handlers(index_html):
        warnings.append(f'index.html:{line}: inline handler {attribute}= is blocked by the CSP  '
                        '(remove the attribute or move the logic into the module)')
    unknown = unclassified_entries()
    if unknown:
        warnings.append('not assigned (neither in the package nor excluded, extend build_release.py):  '
                        + ', '.join(unknown))
    return ok, errors, warnings


def check() -> int:
    ok, errors, warnings = run_checks()
    for line in ok:
        print(f'ok       {line}')
    for line in warnings:
        print(f'WARNING  {line}')
    for line in errors:
        print(f'ERROR    {line}')
    print('check: ' + ('ERROR' if errors else 'OK'))
    return 1 if errors else 0


# ---------------------------------------------------------------------------
# Version bump
# ---------------------------------------------------------------------------

def bump(new_version: str) -> int:
    if not re.fullmatch(SEMVER, new_version):
        raise ReleaseError(f'invalid version {new_version!r} (expected X.Y.Z)')
    old_version = single.read_version()
    changed = []

    def rewrite(name: str, patterns: list[str], replacement, required: bool) -> None:
        path = APP / name
        text, eol = read_keep(path)
        new_text, count = text, 0
        for pattern in patterns:
            new_text, n = re.subn(pattern, replacement, new_text)
            count += n
        if not count:
            if required:
                raise ReleaseError(f'{name}: place of the version not found')
            print(f'note: {name}: no known version pattern, unchanged')
            return
        if new_text != text:
            write_keep(path, new_text, eol)
            changed.append(f'{name} ({count})')

    write_keep(APP / 'VERSION', new_version + '\n')
    changed.append('VERSION')
    rewrite('index.html', [CACHE_BUSTER], lambda m: m.group(1) + new_version, True)
    rewrite('anleitung.html', ANLEITUNG_PATTERNS, lambda m: m.group(1) + new_version + m.group(3), False)
    english.write_manual()
    changed.append('manual.html')
    if release_notes(new_version) is None:
        path = ROOT / CHANGELOG
        text = path.read_text(encoding='utf-8')
        section = (f'## {new_version} ({datetime.date.today().isoformat()})\n\n'
                   f'{DRAFT_MARKER}: describe the changes, then remove this line.\n\n')
        at = text.find('\n## ')
        write_keep(path, text[:at + 1] + section + text[at + 1:] if at >= 0 else text.rstrip() + '\n\n' + section)
        changed.append(f'{CHANGELOG} (section {new_version}, {DRAFT_MARKER})')
    if sync(quiet=True):
        changed.append('sw.js')
    print(f'Version {old_version} -> {new_version}: ' + ', '.join(changed))
    return 0


# ---------------------------------------------------------------------------
# CSP for production hosting
# ---------------------------------------------------------------------------

# Every HTML page a static deployment serves. A static server sends one policy
# for all files, so it must carry the inline-script hashes of each page
# (serve.py computes the policy per document instead).
SHIPPED_HTML = ['index.html', 'anleitung.html', 'manual.html']


def csp(headers: bool) -> int:
    pages = {name: (APP / name).read_text(encoding='utf-8') for name in SHIPPED_HTML}
    policy = serve.content_security_policy('\n'.join(pages.values()))
    for name, html in pages.items():
        for line, attribute in serve.inline_event_handlers(html):
            print(f'note: {name}:{line}: inline handler {attribute}= has no effect under this CSP',
                  file=sys.stderr)
    if headers:
        for name, value in serve.security_headers(policy):
            print(f'{name}: {value}')
    else:
        print(policy)
    return 0


# ---------------------------------------------------------------------------
# Tool detection
# ---------------------------------------------------------------------------

def find_chrome() -> str | None:
    for path in [os.environ.get('CHROME_PATH', '')] + CHROME_CANDIDATES:
        if path and os.path.exists(path):
            return path
    return None


def browser_tools() -> tuple[str | None, str]:
    """(node path, reason if unusable) for the Chrome-based checks."""
    node = shutil.which('node')
    if not node:
        return None, 'Node.js not found'
    version = subprocess.run([node, '--version'], capture_output=True, text=True).stdout.strip()
    major = int(re.match(r'v(\d+)', version).group(1)) if re.match(r'v\d+', version) else 0
    if major < 22:
        return None, f'Node {version or "?"} is too old (22+ required)'
    if not find_chrome():
        return None, 'Chrome/Chromium not found (set CHROME_PATH)'
    return node, ''


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


# ---------------------------------------------------------------------------
# Release build
# ---------------------------------------------------------------------------

def copy_file(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def not_packaged(path: Path) -> bool:
    """True for files inside a NOT_PACKAGED folder of the project."""
    rel = path.relative_to(ROOT).as_posix()
    return any(rel == entry or rel.startswith(f'{entry}/') for entry in NOT_PACKAGED)


def copy_tree(source: Path, target: Path) -> None:
    for path in sorted(source.rglob('*')):
        if path.is_file() and path.name != '.DS_Store' and '__pycache__' not in path.parts and not not_packaged(path):
            copy_file(path, target / path.relative_to(source))


def stage_server(stage: Path, version: str) -> list[str]:
    """Copy the server package; returns the vendor files left out."""
    for name in PACKAGE_FILES:
        copy_file(ROOT / name, stage / name)
    for name in STARTERS:
        copy_file(starter(name), stage / name)
    for name in PACKAGE_DIRS:
        copy_tree(ROOT / name, stage / name)
    for name in OPTIONAL_PACKAGE_DIRS:
        if (ROOT / name).is_dir():
            copy_tree(ROOT / name, stage / name)
    for name in PACKAGE_LOGOS:
        copy_file(ROOT / name, stage / name)
    for name in PACKAGE_TOOLS:
        copy_file(ROOT / name, stage / name)
    for path in sorted((ROOT / PACKAGE_FIXTURES).iterdir()):
        if path.suffix in {'.json', '.svg', '.png'}:
            copy_file(path, stage / PACKAGE_FIXTURES / path.name)
    copy_tree(ROOT / PACKAGE_ACCURACY, stage / PACKAGE_ACCURACY)
    ocr = single.ocr_runtime()
    needed = {ocr['engine'], ocr['worker'], ocr['core'], ocr['core_fallback'], *ocr['langs']}
    skipped = []
    for path in sorted((APP / 'vendor').rglob('*')):
        if not path.is_file() or path.name == '.DS_Store':
            continue
        rel = path.relative_to(APP).as_posix()
        if rel in needed or re.search(r'LICEN[CS]E|COPYING|NOTICE', path.name, re.I):
            copy_file(path, stage / 'app' / rel)
        else:
            skipped.append(rel)
    (stage / 'Start Dromedraft.command').chmod(0o755)
    return skipped


def run_smoke(node: str, html_file: Path) -> str:
    result = subprocess.run([node, str(ROOT / 'tools' / 'smoke-single.mjs'), str(html_file)],
                            capture_output=True, text=True, timeout=300)
    print(result.stdout.rstrip())
    if result.returncode != 0:
        raise ReleaseError('Smoke test of the single file failed:\n' + result.stderr.strip())
    return 'PASS'


def run_journey(node: str, *target: str) -> str:
    """End-to-end test with mouse and keyboard. Returns 'passed/total'."""
    result = subprocess.run([node, str(ROOT / 'tools' / 'e2e.mjs'), *target], capture_output=True, text=True, timeout=900)
    print(result.stdout.rstrip())
    if result.returncode != 0:
        raise ReleaseError('End-to-end test failed:\n' + result.stderr.strip())
    return re.findall(r'^(\d+/\d+) scenarios', result.stdout, re.M)[0]


def verify_website(node: str, site: Path) -> str:
    """The website below a path and without headers of its own, like GitHub Pages."""
    port = free_port()
    server = subprocess.Popen([sys.executable, str(ROOT / 'tools/static-site.py'), str(site), str(port), '/dromedraft/'],
                              stdout=subprocess.PIPE, text=True)
    try:
        server.stdout.readline()
        return run_journey(node, '--base', f'http://localhost:{port}/dromedraft')
    finally:
        server.terminate()
        server.wait(timeout=5)


def run_verification(node: str, server_stage: Path) -> dict:
    """Serve the staged package with its own serve.py and run all suites."""
    port = free_port()
    server = subprocess.Popen([sys.executable, '-u', str(server_stage / 'serve.py'), str(port)],
                              cwd=server_stage, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        line = server.stdout.readline()
        match = re.search(r'(http://localhost:\d+)', line)
        if not match or 'already' in line:
            raise ReleaseError(f'Test server does not start: {line.strip()}')
        base = match.group(1)
        print(f'Verification against {base} (packaged server)')
        with tempfile.TemporaryDirectory() as tmp:
            # Independent suites, each in its own Chrome with a fresh profile.
            pages = ['test.html', 'reference-test.html']
            jobs = [(Path(tmp) / f'{page}.json', page) for page in pages]
            running = [subprocess.Popen([node, 'tools/headless-test.mjs', page, '--base', base, '--json', str(report)],
                                        cwd=server_stage, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                       for report, page in jobs]
            probe = subprocess.run([node, 'tools/csp-probe.mjs', '--base', base],
                                   cwd=server_stage, capture_output=True, text=True, timeout=600)
            data, suites_ok = {'suites': []}, True
            for (report, page), process in zip(jobs, running):
                output, _ = process.communicate(timeout=3600)
                print(output.rstrip())
                suites_ok = suites_ok and process.returncode == 0
                if not report.exists():
                    raise ReleaseError(f'{page} without a result:\n{output.strip()}')
                data['suites'] += json.loads(report.read_text(encoding='utf-8'))['suites']
        print(probe.stdout.rstrip())
        # After the suites: it needs the computer for itself to act in real time.
        journey = run_journey(node, '--base', base)
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
    by_page = {suite['page']: suite for suite in data['suites']}

    def score(page: str) -> str:
        suite = by_page.get(page)
        if not suite:
            return 'missing'
        if suite.get('total') is None:
            return 'PASS' if suite['passed'] else 'FAIL'
        return f"{suite['passedCount']}/{suite['total']}"

    result = {
        'selfTests': score('test.html'),
        'referencePictures': score('reference-test.html'),
        'cspProbe': 'PASS' if probe.returncode == 0 else 'FAIL',
        'endToEnd': journey,
    }
    failed = [s['page'] for s in data['suites'] if not s['passed']]
    if probe.returncode != 0:
        failed.append('CSP probe')
    if failed or not suites_ok:
        raise ReleaseError(f"Verification failed: {', '.join(failed)} ({result})")
    return result


def write_release_manifest(target: Path, version: str, release_date: str, package_type: str,
                           verification: dict) -> None:
    files = {}
    for path in sorted(target.rglob('*')):
        if path.is_file() and path.name != 'RELEASE.json':
            files[path.relative_to(target).as_posix()] = {'sha256': sha256(path), 'bytes': path.stat().st_size}
    payload = {
        'product': 'Dromedraft', 'version': version,
        'releaseDate': release_date, 'packageType': package_type,
        # Only what was really run belongs into the package.
        'verification': {key: value for key, value in verification.items() if not value.startswith('not run')},
        'files': files,
    }
    (target / 'RELEASE.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def make_zip(source: Path, archive: Path, zip_time: tuple) -> None:
    with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
        for path in sorted(source.rglob('*')):
            if not path.is_file():
                continue
            info = zipfile.ZipInfo(f'{source.name}/{path.relative_to(source).as_posix()}', zip_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o755 if path.name.endswith('.command') else 0o644) << 16
            bundle.writestr(info, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def fresh_dir(path: Path) -> Path:
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)
    return path


def release(out_dir: Path, verify: bool, smoke: bool) -> int:
    ok, errors, warnings = run_checks(strict=True)
    for line in warnings:
        print(f'WARNING  {line}')
    if errors:
        for line in errors:
            print(f'ERROR    {line}')
        raise ReleaseError('Consistency check failed (python3 tools/build_release.py --check)')
    version = single.read_version()
    notes = release_notes(version)
    if not notes:
        raise ReleaseError(f'{CHANGELOG}: section "## {version} (YYYY-MM-DD)" is missing')
    if DRAFT_MARKER in notes:
        raise ReleaseError(f'{CHANGELOG}: section {version} is still a {DRAFT_MARKER}')
    date = re.search(r'\((\d{4})-(\d{2})-(\d{2})\)', notes)
    release_date = '-'.join(date.groups())
    zip_time = (int(date.group(1)), int(date.group(2)), int(date.group(3)), 0, 0, 0)

    node, reason = browser_tools()
    if (smoke or verify) and not node:
        print(f'note: browser checks skipped: {reason}')
    out_dir.mkdir(parents=True, exist_ok=True)

    html_name = f'Dromedraft-HTML-{version}'
    html_stage = fresh_dir(out_dir / f'.{html_name}.staging')
    single.build(out_dir=str(html_stage), quiet=True)
    copy_file(ROOT / CHANGELOG, html_stage / CHANGELOG)
    verification = {
        'selfTests': 'not run (--verify)', 'referencePictures': 'not run (--verify)',
        'cspProbe': 'not run (--verify)', 'endToEnd': 'not run (--verify)',
        'endToEndSingleFile': 'not run (--verify)', 'endToEndWebsite': 'not run (--verify)',
        'singleFileSmoke': 'not run',
    }
    if smoke and node:
        verification['singleFileSmoke'] = run_smoke(node, html_stage / 'dromedraft.html')
    elif smoke:
        verification['singleFileSmoke'] = f'skipped ({reason})'

    server_name = f'Dromedraft-{version}'
    server_stage = fresh_dir(out_dir / f'.{server_name}.staging')
    skipped = stage_server(server_stage, version)
    if verify and node:
        verification.update(run_verification(node, server_stage))
        verification['endToEndSingleFile'] = run_journey(node, '--file', str(html_stage / 'dromedraft.html'))
    elif verify:
        verification.update({key: f'skipped ({reason})' for key in
                             ['selfTests', 'referencePictures', 'cspProbe', 'endToEnd', 'endToEndSingleFile', 'endToEndWebsite']})

    web_name = f'Dromedraft-Web-{version}'
    web_stage = fresh_dir(out_dir / f'.{web_name}.staging')
    web.build(web_stage, quiet=True)
    if verify and node:
        verification['endToEndWebsite'] = verify_website(node, web_stage / 'website')

    packages = []
    for stage, name, kind in [(server_stage, server_name, 'server'), (html_stage, html_name, 'single-html'),
                              (web_stage, web_name, 'website')]:
        write_release_manifest(stage, version, release_date, kind, verification)
        target = out_dir / name
        if target.exists():
            shutil.rmtree(target)
        stage.replace(target)
        archive = out_dir / f'{name}.zip'
        make_zip(target, archive, zip_time)
        packages.append(archive)
    (out_dir / f'SHA256SUMS-{version}.txt').write_text(
        ''.join(f'{sha256(p)}  {p.name}\n' for p in packages), encoding='ascii')

    print(f"not shipped (vendor): {', '.join(skipped) or '-'}")
    for key, value in verification.items():
        print(f'{key}: {value}')
    for package in packages:
        print(f'{package.name}: {mb(package.stat().st_size)}')
    return 0


def main(argv: list[str]) -> int:
    def value(flag: str) -> str | None:
        if flag not in argv:
            return None
        index = argv.index(flag)
        if index + 1 >= len(argv):
            raise ReleaseError(f'{flag} expects a value')
        return argv[index + 1]

    if '--help' in argv or '-h' in argv:
        print(__doc__)
        return 0
    # A typo must never start a build that replaces finished packages.
    known = {'--check', '--sync', '--bump', '--csp', '--headers',
             '--verify', '--out', '--no-smoke', '--force'}
    unknown = [arg for arg in argv if arg.startswith('-') and arg not in known]
    if unknown:
        print(f'ERROR: unknown option {", ".join(unknown)} (see --help)', file=sys.stderr)
        return 1

    try:
        if '--check' in argv:
            return check()
        if '--sync' in argv:
            sync()
            return 0
        if '--bump' in argv:
            return bump(value('--bump'))
        if '--csp' in argv:
            return csp('--headers' in argv)
        out = value('--out')
        target = Path(out).resolve() if out else DIST
        version = (APP / 'VERSION').read_text(encoding='utf-8').strip()
        if (target / f'SHA256SUMS-{version}.txt').exists() and '--force' not in argv:
            raise ReleaseError(f'{version} was already built. Use --bump for a new version or --force to replace it.')
        return release(target, '--verify' in argv, '--no-smoke' not in argv)
    except (ReleaseError, single.BuildError, web.BuildError) as error:
        print(f'ERROR: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
