#!/usr/bin/env python3
"""Fill the browser security policy of Dromedraft into deployment
templates (nginx, IIS, Azure Static Web Apps).

Single source of truth is `python3 tools/build_release.py --csp --headers`
(logic in serve.py, verified with tools/csp-probe.mjs against the app).
This script only calls it and fills the result into templates. A static
server sends one policy for all files;
build_release.py --csp already includes the inline-script hashes of every
shipped HTML page (SHIPPED_HTML). add_document_hashes() below only guards
against a page missing there. Nothing else is changed.

The policy does not depend on the configured draw.io address: draw.io opens
in a window of its own and is never framed (frame-src 'none').

Template tokens
  __CSP__                  Content-Security-Policy of the app
  __CSP_TEST__             same, but script-src 'unsafe-inline' and frame-src 'self'
                              (test pages of the testbed image only)
  __PERMISSIONS_POLICY__   Permissions-Policy of the app

Examples
  render-policy.py --print csp
  render-policy.py --template deploy/iis/web.config --out build/web.config
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def canonical_headers(repo: Path) -> dict[str, str]:
    args = [sys.executable, str(repo / 'tools/build_release.py'), '--csp', '--headers']
    result = subprocess.run(args, cwd=repo, capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f'build_release.py --csp failed:\n{result.stderr.strip()}')
    headers = {}
    for line in result.stdout.splitlines():
        name, sep, value = line.partition(': ')
        if sep:
            headers[name.strip().lower()] = value.strip()
    for required in ('content-security-policy', 'permissions-policy'):
        if required not in headers:
            raise SystemExit(f'build_release.py --csp --headers returned no header {required}')
    return headers


# Guard: HTML documents of the runtime package whose inline-script hashes
# must be in script-src. build_release.py --csp covers them already; hashes
# found there are not added twice (serve.inline_script_hashes, same logic).
EXTRA_DOCUMENTS = ('anleitung.html', 'manual.html')


def add_document_hashes(csp: str, repo: Path) -> str:
    sys.path.insert(0, str(repo))
    try:
        import serve  # noqa: E402  (repository module, single source of the hash logic)
    finally:
        sys.path.pop(0)
    extra = []
    for name in EXTRA_DOCUMENTS:
        path = repo / 'app' / name
        if path.is_file():
            extra += [h for h in serve.inline_script_hashes(path.read_text(encoding='utf-8')) if h not in csp]
    if not extra:
        return csp
    return re.sub(r"(script-src [^;]*)", lambda m: m.group(1) + ' ' + ' '.join(dict.fromkeys(extra)), csp, count=1)


def test_csp(csp: str) -> str:
    """Testbed pages carry inline module scripts and frame the app."""
    csp = re.sub(r"script-src [^;]*", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'", csp)
    return re.sub(r"frame-src [^;]*", "frame-src 'self'", csp)


def policy_values(repo: Path) -> dict[str, str]:
    headers = canonical_headers(repo)
    csp, permissions = headers['content-security-policy'], headers['permissions-policy']
    csp = add_document_hashes(csp, repo)
    return {'__CSP__': csp, '__CSP_TEST__': test_csp(csp), '__PERMISSIONS_POLICY__': permissions}


def render(text: str, values: dict[str, str], escape: str) -> str:
    for token, value in values.items():
        if escape == 'json':
            value = json.dumps(value)[1:-1]
        elif escape == 'xml':
            value = value.replace('&', '&amp;').replace('<', '&lt;').replace('"', '&quot;')
        text = text.replace(token, value)
    leftover = sorted(set(re.findall(r'__(?:CSP|CSP_TEST|PERMISSIONS_POLICY)__', text)))
    if leftover:
        raise SystemExit(f'Placeholders not replaced: {leftover}')
    return text


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--repo', default=str(REPO), help='repository root with tools/build_release.py and app/index.html')
    parser.add_argument('--print', dest='what', choices=['csp', 'csp-test', 'permissions'])
    parser.add_argument('--template', help='template with placeholders')
    parser.add_argument('--out', help='output file (default: stdout)')
    parser.add_argument('--escape', choices=['auto', 'none', 'json', 'xml'], default='auto')
    args = parser.parse_args()

    values = policy_values(Path(args.repo).resolve())
    if args.what:
        output = {'csp': values['__CSP__'], 'csp-test': values['__CSP_TEST__'],
                  'permissions': values['__PERMISSIONS_POLICY__']}[args.what]
    elif args.template:
        escape = args.escape
        if escape == 'auto':
            suffix = Path(args.out or args.template).suffix.lower()
            escape = 'json' if suffix == '.json' else 'xml' if suffix in ('.config', '.xml') else 'none'
        output = render(Path(args.template).read_text(encoding='utf-8'), values, escape)
    else:
        parser.error('use --print or --template')

    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(output if output.endswith('\n') else output + '\n', encoding='utf-8')
    else:
        sys.stdout.write(output + ('' if output.endswith('\n') else '\n'))


if __name__ == '__main__':
    main()
