#!/usr/bin/env python3
"""Builds Dromedraft as a finished website: one folder to upload.

    python3 tools/build_web.py [--url https://www.example.org/dromedraft/]
                         [--imprint ADDRESS] [--privacy ADDRESS] [--out DIR]

Result: dist-web/website (default) with everything the browser needs, and
dist-web/README.txt. Suitable for web hosting with Apache (.htaccess is
included) and for hosts without headers of their own, such as GitHub Pages:
for them the security policy is also part of the pages.

--url      address of the website, adds picture and title for shared links
--imprint  address of the legal notice, --privacy of the privacy policy. Both
           appear as links in the application and the manual and can also be
           entered later in dromedraft.config.json.
"""
from __future__ import annotations

import html
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAGES = ['index.html', 'anleitung.html', 'manual.html']
OPTIONS = {'--url', '--imprint', '--privacy', '--out'}


class BuildError(Exception):
    pass


def policy_values() -> dict[str, str]:
    sys.path.insert(0, str(ROOT / 'deploy' / 'scripts'))
    try:
        import importlib
        return importlib.import_module('render-policy').policy_values(ROOT)
    finally:
        sys.path.pop(0)


def insert_after_charset(page: str, tags: list[str]) -> str:
    match = re.search(r'<meta charset="utf-8">', page, re.I)
    if not match:
        raise BuildError('page without <meta charset="utf-8">')
    return page[:match.end()] + ''.join(f'\n  {tag}' for tag in tags) + page[match.end():]


def preview_tags(page: str, url: str) -> list[str]:
    """Title, text and picture for shared links, in English like the picture.
    Needs the absolute address."""
    title = re.search(r'<title>(.*?)</title>', page, re.S).group(1).strip()
    text = 'Turn a picture of a diagram into a diagram you can edit in draw.io.'
    meta = lambda name, value: f'<meta property="{name}" content="{html.escape(value, quote=True)}">'
    return [f'<link rel="canonical" href="{html.escape(url, quote=True)}">', meta('og:type', 'website'), meta('og:locale', 'en_US'),
            meta('og:locale:alternate', 'de_DE'),
            meta('og:url', url), f'<meta property="og:title" content="{title}">', f'<meta property="og:description" content="{text}">',
            meta('og:image', url + 'assets/og-image.png'), meta('og:image:width', '1200'), meta('og:image:height', '630'),
            '<meta name="twitter:card" content="summary_large_image">']


def web_address(value: str) -> str:
    if not re.match(r'https?://[^/\s]+', value):
        raise BuildError(f'--url expects an address with https://, not "{value}"')
    return value.rstrip('/') + '/'


def build(out_dir: str | Path | None = None, url: str | None = None, imprint: str = '', privacy: str = '', quiet: bool = False) -> Path:
    out = Path(out_dir or ROOT / 'dist-web').resolve()
    site = out / 'website'
    out.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(['sh', str(ROOT / 'deploy/scripts/package-runtime.sh'), str(ROOT), str(site)], capture_output=True, text=True)
    if result.returncode != 0:
        raise BuildError(result.stderr.strip())
    values = policy_values()
    # frame-ancestors only works as a header; browsers warn about it in a page.
    policy = re.sub(r";\s*frame-ancestors [^;]*", '', values['__CSP__'])
    address = web_address(url) if url else None
    for name in PAGES:
        page = (site / name).read_text(encoding='utf-8')
        tags = [f'<meta http-equiv="Content-Security-Policy" content="{policy}">']
        if address and name == 'index.html':
            tags += preview_tags(page, address)
        (site / name).write_text(insert_after_charset(page, tags), encoding='utf-8')
    if address:
        shutil.copyfile(ROOT / 'docs/brand/og-image.png', site / 'assets/og-image.png')
    template = (ROOT / 'deploy/apache/htaccess.template').read_text(encoding='utf-8')
    for token, value in values.items():
        template = template.replace(token, value)
    # The explanation at the top names the placeholders in general.
    if re.search(r'"__(?:CSP|CSP_TEST|PERMISSIONS_POLICY)__"', template):
        raise BuildError('.htaccess: placeholders not replaced')
    (site / '.htaccess').write_text(template.replace(' (__*__)', ''), encoding='utf-8')
    (site / '.nojekyll').write_text('', encoding='utf-8')
    config = {
        '_note': 'drawioUrl: target of "Open in draw.io", false hides the handover. '
                    'imprintUrl and privacyUrl: addresses of legal notice and privacy policy, empty = no link.',
        'drawioUrl': 'https://app.diagrams.net', 'imprintUrl': imprint, 'privacyUrl': privacy,
    }
    (site / 'dromedraft.config.json').write_text(json.dumps(config, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (out / 'README.txt').write_text(README, encoding='utf-8')
    if not quiet:
        files = [path for path in site.rglob('*') if path.is_file()]
        print(f'{site}: {len(files)} files, {sum(path.stat().st_size for path in files) / 1e6:.1f} MB')
    return site


README = '''Dromedraft as a website
=======================

The folder "website" is the finished website. It needs no database, no PHP and
no server program.

1. Prepare
   - The domain needs an SSL certificate. Without HTTPS browsers block the
     screen capture.
   - Enter the addresses of your legal notice and privacy policy in
     "website/dromedraft.config.json":
       "imprintUrl": "https://www.example.org/legal-notice",
       "privacyUrl": "https://www.example.org/privacy"
     They then appear in the application and in the manual.

2. Upload
   - Put the CONTENT of "website" into the folder your domain points to, by
     SFTP or with the file manager of your provider. A subfolder such as
     /dromedraft/ works as well.
   - Upload the file .htaccess, too. It is hidden on a Mac, Command+Shift+Dot
     shows it in the Finder.
   - If there already is a .htaccess of your own, use a subfolder.

3. Check
   - Open the address and try the example image.
   - http:// has to redirect to https://.
   - If "Internal Server Error" appears, your provider does not allow a line of
     the .htaccess. Rename the file, the application runs without it.

Update: upload the content of "website" again and keep your own
dromedraft.config.json.

Which information your website needs depends on you as the operator. The web
server sees the IP address of visitors. The application processes pictures and
diagrams in the browser. "Open in draw.io" calls app.diagrams.net. This belongs
into your privacy policy.

The page opens in German. Visitors switch to English at the top right, a link
with ?lang=en at the end opens it in English.

License: Apache License 2.0, see LICENSE, NOTICE and THIRD_PARTY_LICENSES.txt
in the folder "website".
'''


def main(argv: list[str]) -> int:
    if '--help' in argv or '-h' in argv:
        print(__doc__)
        return 0
    values = dict(zip(argv[::2], argv[1::2]))
    if len(argv) % 2 or set(values) - OPTIONS:
        print('ERROR: unknown or incomplete option (see --help)', file=sys.stderr)
        return 1
    try:
        build(values.get('--out'), values.get('--url'), values.get('--imprint', ''), values.get('--privacy', ''))
        return 0
    except BuildError as error:
        print(f'ERROR: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
