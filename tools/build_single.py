#!/usr/bin/env python3
"""Builds the single-file edition of Dromedraft.

Creates dist-html/dromedraft.html: one HTML file that works completely after a
double click (file://). To get there,

  - the ES modules are bundled into classic scripts (__mods registry). The
    list of modules comes from the import graph starting at js/app.js
    (depth-first, post-order = dependencies first); modules that only tests
    need are not part of the bundle,
  - CSS and Tesseract.js are embedded inline,
  - worker, WASM core and language data are embedded as Base64
    (window.__TESS_INLINE; ocr.js builds a chain of blob workers from it),
  - the file:// notice is removed (this edition is meant for file://).

Supported module syntax (anything else stops the build):
  import { a, b as c } from './x.js';   import './x.js';
  export function|async function|function*|class|const NAME

Usage: python3 tools/build_single.py [--out FOLDER] [--graph]
       --graph  only prints the import graph (order of the bundle)
"""
import base64
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, 'app')
JS_DIR = os.path.join(APP, 'js')
OUT_DIR = os.path.join(ROOT, 'dist-html')
ENTRY = 'app'
# Shipped with every package; the single file also embeds their texts.
LICENSE_FILES = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt']


class BuildError(Exception):
    """A build invariant is violated; the message names file and cause."""


def read_text(path, newline=None):
    """newline='' keeps line endings untouched (vendor code is embedded verbatim)."""
    with open(path, encoding='utf-8', newline=newline) as handle:
        return handle.read()


def read_version():
    path = os.path.join(APP, 'VERSION')
    if not os.path.exists(path):
        raise BuildError('VERSION is missing (the only source of the version, content for example "1.0.0").')
    version = read_text(path).strip()
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?', version):
        raise BuildError(f'VERSION does not contain a valid version number: {version!r}')
    return version


# ---------------------------------------------------------------------------
# JavaScript scanning
# ---------------------------------------------------------------------------

_REGEX_PREFIX_CHARS = set('(,=:[!&|?{};+-*%<>~^')
_REGEX_PREFIX_WORDS = {
    'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete',
    'void', 'throw', 'yield', 'await', 'instanceof',
}
_IDENT_START = re.compile(r'[A-Za-z_$\u00c0-\uffff]')
_IDENT = re.compile(r'[A-Za-z0-9_$\u00c0-\uffff]+')


def mask_js(src):
    """Blank out comments and the bodies of string, template and regex
    literals (newlines kept), so offsets and line numbers stay valid while
    keyword searches only see real code. Returns (masked, consistent); the
    flag is False when brackets do not balance afterwards (scanner desync)."""
    out = list(src)
    n = len(src)
    i = 0
    last_sig, last_word = '', ''
    depth = 0
    templates = []  # brace depth at which each open `${` started

    def blank(a, b):
        for k in range(a, min(b, n)):
            if out[k] != '\n':
                out[k] = ' '

    def scan_template(j):
        # j points behind '`' or behind the '}' closing a substitution
        start = j
        while j < n:
            ch = src[j]
            if ch == '\\':
                j += 2
                continue
            if ch == '`':
                blank(start, j)
                return j + 1, False
            if ch == '$' and j + 1 < n and src[j + 1] == '{':
                blank(start, j)
                return j + 2, True
            j += 1
        blank(start, n)
        return n, False

    while i < n:
        c = src[i]
        if c in ' \t\r\n':
            i += 1
            continue
        if src.startswith('//', i):
            j = src.find('\n', i)
            j = n if j < 0 else j
            blank(i, j)
            i = j
            continue
        if src.startswith('/*', i):
            j = src.find('*/', i + 2)
            j = n if j < 0 else j + 2
            blank(i, j)
            i = j
            continue
        if c in '"\'':
            j = i + 1
            while j < n and src[j] != c and src[j] != '\n':
                j += 2 if src[j] == '\\' else 1
            blank(i + 1, j)
            i = j + 1
            last_sig, last_word = c, ''
            continue
        if c == '`':
            i, opened = scan_template(i + 1)
            if opened:
                templates.append(depth)
                depth += 1
                last_sig, last_word = '{', ''
            else:
                last_sig, last_word = '`', ''
            continue
        if c == '/' and (last_sig == '' or last_sig in _REGEX_PREFIX_CHARS or last_word in _REGEX_PREFIX_WORDS):
            j, in_class = i + 1, False
            while j < n and src[j] != '\n':
                ch = src[j]
                if ch == '\\':
                    j += 2
                    continue
                if ch == '[':
                    in_class = True
                elif ch == ']':
                    in_class = False
                elif ch == '/' and not in_class:
                    break
                j += 1
            if j < n and src[j] == '/':
                blank(i + 1, j)
                j += 1
                while j < n and src[j].isalpha():
                    j += 1
                i = j
                last_sig, last_word = ')', ''
                continue
        if c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if templates and templates[-1] == depth:
                templates.pop()
                i, opened = scan_template(i + 1)
                if opened:
                    templates.append(depth)
                    depth += 1
                    last_sig, last_word = '{', ''
                else:
                    last_sig, last_word = '`', ''
                continue
        if _IDENT_START.match(c):
            m = _IDENT.match(src, i)
            last_word, last_sig = m.group(0), 'a'
            i = m.end()
            continue
        if c.isdigit():
            m = re.compile(r'[0-9A-Za-z_.]+').match(src, i)
            last_sig, last_word = '0', ''
            i = m.end()
            continue
        last_sig, last_word = c, ''
        i += 1
    masked = ''.join(out)
    consistent = not templates and all(
        masked.count(a) == masked.count(b) for a, b in ('()', '[]', '{}'))
    return masked, consistent


def line_of(src, offset):
    return src.count('\n', 0, offset) + 1


_NAME = r'[A-Za-z_$][\w$]*'
_IMPORT_NAMED = re.compile(r'import\s*\{([^}]*)\}\s*from\s*(["\'])([^"\']*)\2\s*;?')
_IMPORT_BARE = re.compile(r'import\s*(["\'])([^"\']*)\1\s*;?')
_EXPORT_DECL = re.compile(
    r'export(\s+)(?:async\s+function\s*\*?|function\s*\*?|class|const)\s*(' + _NAME + r')')


def parse_module(module_id):
    """Parse one module. Returns {'id', 'path', 'src', 'imports', 'exports',
    'edits'}; raises BuildError on unsupported syntax."""
    path = os.path.join(JS_DIR, *module_id.split('/')) + '.js'
    rel = posixpath.join('js', module_id + '.js')
    if not os.path.isfile(path):
        raise BuildError(f'{rel}: file is missing')
    src = read_text(path)
    masked, consistent = mask_js(src)
    if not consistent:
        print(f'warning: {rel}: scanner out of sync (brackets), the syntax check relies on node --check',
              file=sys.stderr)

    def fail(offset, message):
        raise BuildError(f'{rel}:{line_of(src, offset)}: {message}')

    for m in re.finditer(r'\bimport\s*\(', masked):
        fail(m.start(), 'dynamic import is not supported in the single-file bundle')
    for m in re.finditer(r'\bimport\s*\.\s*meta\b', masked):
        fail(m.start(), 'import.meta is not supported in the single-file bundle')

    imports, exports, edits = [], [], []
    for m in re.finditer(r'(?m)^[ \t]*(import|export)\b', masked):
        keyword, start = m.group(1), m.start(1)
        if keyword == 'import':
            named = _IMPORT_NAMED.match(src, start)
            bare = _IMPORT_BARE.match(src, start)
            if named and named.end() <= len(masked) and '{' in masked[start:named.end()]:
                clause = masked[start + masked[start:].index('{') + 1:start + masked[start:].index('}')]
                specifier, end = named.group(3), named.end()
            elif bare:
                clause, specifier, end = None, bare.group(2), bare.end()
            else:
                head = src[start:start + 60].split('\n')[0]
                if re.match(r'import\s*\*', head):
                    fail(start, 'import * is not supported (use named imports)')
                fail(start, f'unsupported import (named imports only): {head!r}')
            names = []
            if clause is not None:
                for part in [p.strip() for p in clause.split(',') if p.strip()]:
                    pm = re.fullmatch(r'(' + _NAME + r')(?:\s+as\s+(' + _NAME + r'))?', part)
                    if not pm:
                        fail(start, f'import clause not supported: {part!r}')
                    if pm.group(1) == 'default':
                        fail(start, 'default imports are not supported')
                    names.append((pm.group(1), pm.group(2) or pm.group(1)))
            imports.append({'specifier': specifier, 'names': names, 'offset': start})
            edits.append((start, end, None))
            continue
        decl = _EXPORT_DECL.match(src, start)
        if decl and masked[start:decl.end()] == src[start:decl.end()]:
            exports.append(decl.group(2))
            edits.append((start, start + len('export') + len(decl.group(1)), ''))
            continue
        head = src[start:start + 60].split('\n')[0]
        if re.match(r'export\s+default\b', head):
            fail(start, 'export default is not supported')
        if re.match(r'export\s*[{*]', head):
            fail(start, 'export {...} / export * are not supported (export declarations)')
        if re.match(r'export\s+(let|var)\b', head):
            fail(start, 'export let/var (live binding) is not supported; use const plus an accessor function')
        fail(start, f'unsupported export: {head!r}')

    # Anything left that still looks like module syntax (e.g. indented or
    # mid-line statements) would break the classic-script bundle.
    stray = re.search(r'(?:^|[;{}])\s*(?:import\s*[{\'"*]|export\s+)', blank_edits(masked, edits))
    if stray:
        fail(stray.start(), 'import/export outside of the top level or not at the start of a line')
    dupes = sorted({name for name in exports if exports.count(name) > 1})
    if dupes:
        raise BuildError(f'{rel}: duplicate exports: {", ".join(dupes)}')
    return {'id': module_id, 'rel': rel, 'src': src, 'imports': imports, 'exports': exports, 'edits': edits}


def blank_edits(text, edits):
    chars = list(text)
    for start, end, _ in edits:
        for k in range(start, end):
            if chars[k] != '\n':
                chars[k] = ' '
    return ''.join(chars)


def resolve_specifier(importer, specifier, rel):
    if not specifier.startswith(('./', '../')):
        raise BuildError(f'{rel}: only relative imports (./ or ../) are supported: {specifier!r}')
    if not specifier.endswith('.js'):
        raise BuildError(f'{rel}: import path has to end with .js: {specifier!r}')
    target = posixpath.normpath(posixpath.join(posixpath.dirname(importer), specifier[:-3]))
    if target.startswith('../') or target == '..' or target.startswith('/'):
        raise BuildError(f'{rel}: import leaves js/: {specifier!r}')
    return target


def module_graph(entry=ENTRY):
    """Depth-first walk over the static import graph from js/<entry>.js.

    Returns (order, modules): order is the post-order (every module after
    all of its dependencies), modules maps id -> parse_module() result plus
    'deps'. Raises BuildError on cycles, missing files or imported names that
    the target module does not export."""
    modules, order = {}, []
    state = {}  # id -> 'visiting' | 'done'

    def visit(module_id, stack):
        if state.get(module_id) == 'done':
            return
        if state.get(module_id) == 'visiting':
            cycle = stack[stack.index(module_id):] + [module_id]
            raise BuildError('Import cycle:  ' + ' -> '.join(cycle))
        state[module_id] = 'visiting'
        info = parse_module(module_id)
        info['deps'] = []
        for item in info['imports']:
            target = resolve_specifier(module_id, item['specifier'], info['rel'])
            item['target'] = target
            if target not in info['deps']:
                info['deps'].append(target)
            visit(target, stack + [module_id])
        modules[module_id] = info
        state[module_id] = 'done'
        order.append(module_id)

    visit(entry, [])
    for info in modules.values():
        for item in info['imports']:
            exported = set(modules[item['target']]['exports'])
            missing = [name for name, _ in item['names'] if name not in exported]
            if missing:
                raise BuildError(f"{info['rel']}:{line_of(info['src'], item['offset'])}: "
                                 f"js/{item['target']}.js does not export: {', '.join(missing)}")
    return order, modules


def all_module_ids():
    ids = []
    for base, _, files in os.walk(JS_DIR):
        for name in files:
            if name.endswith('.js'):
                rel = os.path.relpath(os.path.join(base, name), JS_DIR)
                ids.append(rel[:-3].replace(os.sep, '/'))
    return sorted(ids)


# ---------------------------------------------------------------------------
# Static assets and OCR runtime (shared with build_release.py / sw.js)
# ---------------------------------------------------------------------------

_LOCAL_REF = re.compile(r'\b(?:src|href)\s*=\s*"([^"]+)"')


def local_refs(html):
    """Local src/href targets of an HTML document (inline scripts, comments
    and external/data URLs excluded), in document order."""
    html = re.sub(r'<!--.*?--!?>', '', html, flags=re.S)
    html = re.sub(r'(<script\b[^>]*>).*?(</script\b[^>]*>)', r'\1\2', html, flags=re.S | re.I)
    refs = []
    for ref in _LOCAL_REF.findall(html):
        if re.match(r'^(?:[a-z][a-z0-9+.-]*:|//|#)', ref, re.I):
            continue
        ref = re.split(r'[?#]', ref)[0]
        if ref and ref not in refs:
            refs.append(ref)
    return refs


def static_assets():
    """App-shell files besides the module graph: everything index.html links
    (except js/ and vendor/), manifest icons and url() targets in that CSS."""
    import json
    assets = []

    def add(path):
        path = posixpath.normpath(path)
        if path not in assets:
            assets.append(path)

    for ref in local_refs(read_text(os.path.join(APP, 'index.html'))):
        if ref.startswith(('js/', 'vendor/')):
            continue
        add(ref)
    for ref in list(assets):
        full = os.path.join(APP, *ref.split('/'))
        if ref.endswith('.webmanifest') and os.path.isfile(full):
            manifest = json.loads(read_text(full))
            for icon in manifest.get('icons', []):
                add(posixpath.join(posixpath.dirname(ref), icon['src']))
        if ref.endswith('.css') and os.path.isfile(full):
            for url in re.findall(r'url\(\s*["\']?([^"\')]+)', read_text(full)):
                if not re.match(r'^(?:[a-z][a-z0-9+.-]*:|//|#)', url, re.I):
                    add(posixpath.join(posixpath.dirname(ref), url.split('?')[0].split('#')[0]))
    return assets


def ocr_runtime():
    """Files the OCR engine actually requests, derived from js/ocr.js.

    tesseract.js picks the core by OEM and WebAssembly SIMD support:
    LSTM-only engines (OEM 1 or 3 without legacyCore) load
    tesseract-core-simd-lstm.wasm.js, or tesseract-core-lstm.wasm.js on
    browsers without SIMD. The *.wasm.js cores embed their WASM binary, so the
    separate *.wasm files and the non-LSTM cores are never requested.
    Returns {'engine', 'worker', 'core', 'core_fallback', 'langs'}."""
    src = read_text(os.path.join(JS_DIR, 'ocr.js'))
    call = re.search(r"createWorker\(\s*'([a-z_]+(?:\+[a-z_]+)*)'\s*,\s*(\d)", src)
    if not call:
        raise BuildError("js/ocr.js: createWorker('<languages>', <oem>, ...) not found; check the list of OCR files")
    langs, oem = call.group(1).split('+'), int(call.group(2))
    for needle in ("'vendor/tesseract/worker.min.js'", "'vendor/tesseract/'", "'vendor/tessdata/'"):
        if needle not in src:
            raise BuildError(f'js/ocr.js: expected path {needle} is missing; check the list of OCR files')
    lstm = oem in (1, 3) and 'legacyCore' not in src
    flavour = '-lstm' if lstm else ''
    runtime = {
        'engine': 'vendor/tesseract/tesseract.min.js',
        'worker': 'vendor/tesseract/worker.min.js',
        'core': f'vendor/tesseract/tesseract-core-simd{flavour}.wasm.js',
        'core_fallback': f'vendor/tesseract/tesseract-core{flavour}.wasm.js',
        'langs': [f'vendor/tessdata/{lang}.traineddata.gz' for lang in langs],
    }
    for path in [runtime['engine'], runtime['worker'], runtime['core'], runtime['core_fallback'], *runtime['langs']]:
        if not os.path.isfile(os.path.join(APP, *path.split('/'))):
            raise BuildError(f'OCR file is missing: {path}')
    return runtime


# ---------------------------------------------------------------------------
# Bundling
# ---------------------------------------------------------------------------

def escape_inline_script(code, label):
    """Make code safe inside an inline <script>: the HTML tokenizer must not
    see '</script' (ends the element) or '<!--' followed by '<script' (the
    'double escaped' state swallows the real end tag). '<\\/' and '\\x3C' are
    equivalent in JS strings, templates and regex literals; String.raw would
    keep the backslash, so such templates are rejected."""
    if re.search(r'String\.raw`[^`]*(?:</script|<!--|<script)', code, re.I):
        raise BuildError(f'{label}: String.raw template contains </script, <script or <!--')
    code = re.sub(r'</(script)', r'<\\/\1', code, flags=re.I)
    code = re.sub(r'<(!--|script)', r'\\x3C\1', code, flags=re.I)
    return code


def bundle_modules(order, modules):
    parts = ['var __mods = {};']
    for module_id in order:
        info = modules[module_id]
        src = info['src']
        # imports are hoisted in ES modules: declare them first
        header = []
        for item in info['imports']:
            if item['names']:
                bindings = ', '.join(name if name == alias else f'{name}: {alias}' for name, alias in item['names'])
                header.append('const { %s } = __mods["%s"];' % (bindings, item['target']))
        for start, end, replacement in sorted(info['edits'], reverse=True):
            # removed imports keep their line breaks, so module lines map 1:1
            src = src[:start] + (replacement if replacement is not None else '\n' * src.count('\n', start, end)) + src[end:]
        ret = ('return { %s };' % ', '.join(info['exports'])) if info['exports'] else 'return {};'
        src = escape_inline_script(src, info['rel'])
        # marker, wrapper and header take exactly two lines before the source
        parts.append('// ---- js/%s.js\n__mods["%s"] = (function () {\n\'use strict\'; %s\n%s\n%s\n})();'
                     % (module_id, module_id, ' '.join(header), src, ret))
    return '\n'.join(parts)


def node_syntax_check(code, label):
    """Parse the bundle as a classic script (strict wrappers included) with
    node, if available. Catches top-level await, strict-mode early errors
    and anything the transformation broke."""
    node = shutil.which('node')
    if not node:
        print('note: node not found, syntax check of the bundle skipped', file=sys.stderr)
        return
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, 'bundle.cjs')  # .cjs: never re-parsed as ES module
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write(code)
        result = subprocess.run([node, '--check', path], capture_output=True, text=True)
        if result.returncode != 0:
            detail = (result.stderr or result.stdout).strip()
            for variant in sorted({os.path.realpath(path), path}, key=len, reverse=True):
                detail = detail.replace(variant, label)
            detail = '\n'.join(line for line in detail.splitlines()
                                if not line.lstrip().startswith(('at ', 'Node.js v')))
            where = re.search(re.escape(label) + r':(\d+)', detail)
            if where:  # map the bundle line back to its module
                lines = code.splitlines()[:int(where.group(1))]
                marker = next((l for l in reversed(lines) if l.startswith('// ---- js/')), None)
                if marker:
                    marker_line = len(lines) - lines[::-1].index(marker)
                    detail = f'{marker[8:]}:{int(where.group(1)) - marker_line - 2}\n' + detail
            raise BuildError(f'{label}: syntax error in the bundled code:\n{detail}')


def b64(path):
    with open(path, 'rb') as handle:
        return base64.b64encode(handle.read()).decode('ascii')


_EMBEDDED_WASM = re.compile(r'="data:application/octet-stream;base64,([A-Za-z0-9+/=]{1000,})"')


def split_core(core_path):
    """Split an Emscripten *.wasm.js core into (loader without the embedded
    binary, base64 WASM). The loader keeps a plain file name instead of the
    data URI; ocr.js hands the binary over as Module.wasmBinary, which
    Emscripten prefers over any URL. Saves one base64 layer (about 5 MB)."""
    src = read_text(core_path, newline='')
    found = _EMBEDDED_WASM.findall(src)
    if len(found) != 1:
        raise BuildError(f'{os.path.basename(core_path)}: embedded WASM not found or ambiguous  '
                         '(tesseract.js update? check the shim in js/ocr.js and split_core)')
    wasm_b64 = found[0]
    if base64.b64decode(wasm_b64[:8])[:4] != b'\0asm':
        raise BuildError(f'{os.path.basename(core_path)}: embedded data is not WASM')
    loader = _EMBEDDED_WASM.sub(lambda m: '="' + os.path.basename(core_path)[:-3] + '"', src)
    return loader, wasm_b64


def license_block():
    """Notice and third-party licenses (these end with the Apache text) as an
    inert data block, so the single file carries them when passed on alone."""
    for name in LICENSE_FILES:
        if not os.path.isfile(os.path.join(ROOT, name)):
            raise BuildError(f'{name} is missing (license texts belong into every package)')
    text = '\n'.join(read_text(os.path.join(ROOT, name)) for name in LICENSE_FILES[1:])
    if re.search(r'</?script|<!--', text, re.I):
        raise BuildError('license texts contain <script or <!--')
    return '<script type="text/plain" id="licenses">\n' + text + '</script>\n'


def build(out_dir=OUT_DIR, quiet=False):
    """Build the single-file variant into out_dir. Returns the HTML path."""
    order, modules = module_graph()
    version = read_version()
    html = read_text(os.path.join(APP, 'index.html'))

    # strip the file:// guard (this build is meant to run on file://)
    start = html.find('/* BUILD:STRIP-START')
    end = html.find('/* BUILD:STRIP-END */')
    if start < 0 or end < 0:
        raise BuildError('index.html: markers BUILD:STRIP-START/END are missing')
    html = html[:start] + html[end + len('/* BUILD:STRIP-END */'):]

    # inline the stylesheet
    css = read_text(os.path.join(APP, 'css', 'app.css'))
    if re.search(r'</style', css, re.I):
        raise BuildError('css/app.css contains </style')
    link_re = re.compile(r'<link rel="stylesheet" href="css/app\.css">')
    if not link_re.search(html):
        raise BuildError('index.html: <link rel="stylesheet" href="css/app.css"> is missing')
    html = link_re.sub(lambda m: '<style>\n' + css + '\n</style>', html)

    # A file:// build neither needs nor can register a web manifest. Keep the
    # installed/server variant as the PWA; the single file uses embedded assets.
    html = re.sub(r'\s*<link rel="manifest" href="manifest\.webmanifest">', '', html)
    icon_data = 'data:image/svg+xml;base64,' + b64(os.path.join(APP, 'assets', 'dromedraft.svg'))
    html = re.sub(r'href="assets/dromedraft\.svg"', f'href="{icon_data}"', html)

    ocr = ocr_runtime()
    tess = escape_inline_script(read_text(os.path.join(APP, *ocr['engine'].split('/')), newline=''),
                                'tesseract.min.js')
    tag_re = re.compile(r'<script src="vendor/tesseract/tesseract\.min\.js"[^>]*></script>')
    if not tag_re.search(html):
        raise BuildError('index.html: <script src="vendor/tesseract/tesseract.min.js"> is missing')
    html = tag_re.sub(lambda m: '<script>\n' + tess + '\n</script>', html)

    # Embedded OCR artifacts. Only the SIMD/LSTM core: ocr.js reroutes every
    # core request to it, and Chromium has WebAssembly SIMD since version 91.
    loader, wasm_b64 = split_core(os.path.join(APP, *ocr['core'].split('/')))
    langs = {os.path.basename(path).split('.')[0]: path for path in ocr['langs']}
    if set(langs) != {'deu', 'eng'}:
        raise BuildError(f'OCR languages {sorted(langs)} do not match the inline shim in js/ocr.js (deu, eng)')
    inline_data = (
        '<script>\nwindow.__TESS_INLINE = {\n'
        f'  worker: "{b64(os.path.join(APP, *ocr["worker"].split("/")))}",\n'
        f'  coreJs: "{base64.b64encode(loader.encode("utf-8")).decode("ascii")}",\n'
        f'  wasm: "{wasm_b64}",\n'
        f'  deu: "{b64(os.path.join(APP, *langs["deu"].split("/")))}",\n'
        f'  eng: "{b64(os.path.join(APP, *langs["eng"].split("/")))}"\n'
        '};\n</script>'
    )
    bundle = bundle_modules(order, modules)
    node_syntax_check(bundle, 'Bundle')
    module_re = re.compile(r'<script type="module" src="js/app\.js(?:\?[^"#]*)?"></script>')
    if not module_re.search(html):
        raise BuildError('index.html: <script type="module" src="js/app.js"> is missing')
    html = module_re.sub(lambda m: inline_data + '\n<script>\n' + bundle + '\n</script>', html)

    leftovers = [ref for ref in local_refs(html) if ref != 'anleitung.html']
    if leftovers:
        raise BuildError('local references that are not embedded in the single file: ' + ', '.join(leftovers))

    head, body_end, tail = html.rpartition('</body>')
    if not body_end:
        raise BuildError('index.html: </body> is missing')
    html = head + license_block() + body_end + tail

    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, 'dromedraft.html')
    with open(out_path, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(html)
    size_mb = os.path.getsize(out_path) / 1e6

    # companion files
    for name in LICENSE_FILES:
        shutil.copyfile(os.path.join(ROOT, name), os.path.join(out_dir, name))
    for name in ('anleitung.html', 'manual.html'):
        shutil.copyfile(os.path.join(APP, name), os.path.join(out_dir, name))
    title = f'Dromedraft {version}, single-file edition'
    with open(os.path.join(out_dir, 'README.txt'), 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(
            f'{title}\n{"=" * len(title)}\n\n'
            'Start: double-click dromedraft.html (Chrome or Edge recommended).\n'
            'No server, no installation, no Python. Everything runs in the file,\n'
            'including screen capture and local text recognition.\n\n'
            'Notes:\n'
            '- Language: switch between German and English with the globe at the\n'
            '  top right.\n'
            '- Analysis, import, preview, saving and export work without internet\n'
            '  and without a backend.\n'
            '- "Open in draw.io" hands the diagram over to app.diagrams.net and\n'
            '  needs the internet. Without it, save as .drawio and open the file in\n'
            '  draw.io Desktop.\n'
            '- The first text recognition unpacks the embedded engine and takes a\n'
            '  few seconds, after that it is fast.\n'
            '- Before inserting, the app compares source and result and shows the\n'
            '  confidence for each object.\n'
            f'- The file is large (~{size_mb:.0f} MB) because it contains the complete\n'
            '  text recognition for German and English.\n'
            '- Manual: manual.html (English) and anleitung.html (German) in the same\n'
            '  folder. The chapter about installation is for the server version,\n'
            '  this file only needs the double click.\n'
            '- License: Apache License 2.0, see LICENSE, NOTICE and\n'
            '  THIRD_PARTY_LICENSES.txt in the same folder.\n'
        )

    if not quiet:
        skipped = [m for m in all_module_ids() if m not in modules]
        print(f'Modules ({len(order)}): ' + ', '.join(order))
        if skipped:
            print('not bundled (not reachable from js/app.js, for example only used by tests): ' + ', '.join(skipped))
        print(f'written: {out_path} ({size_mb:.1f} MB)')
    return out_path


def main(argv):
    out_dir = OUT_DIR
    if '--out' in argv:
        out_dir = os.path.abspath(argv[argv.index('--out') + 1])
    try:
        if '--graph' in argv:
            order, modules = module_graph()
            for module_id in order:
                deps = modules[module_id]['deps']
                print(f'js/{module_id}.js' + (f'  <- {", ".join(deps)}' if deps else ''))
            return 0
        build(out_dir)
    except BuildError as error:
        print(f'ERROR: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
