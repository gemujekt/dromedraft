#!/usr/bin/env python3
"""English edition: creates the manual and checks the interface.

  python3 tools/build_english.py            write manual.html again
  python3 tools/build_english.py --check    only check, exit code 1 on a deviation
  python3 tools/build_english.py --missing  texts of the manual without a translation as JSON

German is the source language. Structure, design and script of the English
manual come from anleitung.html, its texts from docs/manual/en.json (German
text -> English text). Pictures between <!-- picture:NAME --> and
<!-- /picture --> are kept from manual.html; tools/manual-images.mjs draws them
with the English interface. The texts of the application are in js/lang/en.js;
the check compares them with index.html and the code.
"""

from __future__ import annotations

from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'app'
SOURCE = APP / 'anleitung.html'
TARGET = APP / 'manual.html'
TABLE = ROOT / 'docs' / 'manual' / 'en.json'

INLINE = {'a', 'abbr', 'b', 'br', 'code', 'em', 'i', 'kbd', 'mark', 'small', 'span', 'strong', 'sub', 'sup', 'wbr'}
ATTRIBUTES = ('alt', 'aria-label', 'content', 'data-label', 'placeholder', 'title')
PICTURE = re.compile(r'(<!-- picture:([\w-]+) -->)(.*?)(<!-- /picture -->)', re.S)
TOKEN = re.compile(r'<!--.*?-->|<(?:script|style)\b.*?</(?:script|style)>|<[^>]+>|[^<]+', re.S)
ATTRIBUTE = re.compile(r'\b(%s)="([^"]*)"' % '|'.join(ATTRIBUTES))
LETTERS = re.compile(r'[^\W\d_]{2}')


def versioned(text: str) -> str:
    """Texts that name the version keep a placeholder in the table."""
    return text.replace((APP / 'VERSION').read_text(encoding='utf-8').strip(), '{version}')


def squeeze(text: str) -> str:
    return re.sub(r'\s+', ' ', text).strip()


def has_words(markup: str) -> bool:
    return bool(LETTERS.search(re.sub(r'&\w+;|<[^>]+>', ' ', markup)))


def pieces(tokens: list[str]) -> list[str]:
    """Cuts a run of text and inline tags into markup and translatable texts.

    A tag whose partner lies outside of the run separates two texts. Elements
    that wrap a whole text and elements without words, such as a chapter
    number, stay outside of it, so the table holds little markup."""
    stack: list[int] = []
    partner: dict[int, int] = {}
    for index, token in enumerate(tokens):
        if token.startswith('</'):
            if stack:
                partner[stack.pop()] = index
        elif token.startswith('<') and not re.match(r'<(br|wbr)\b', token):
            stack.append(index)
    closing = {end: start for start, end in partner.items()}

    def whole(start: int, end: int) -> list[str]:
        """Pieces of tokens[start:end], which is balanced."""
        units: list[tuple[int, int]] = []
        at = start
        while at < end:
            stop = partner.get(at, at) + 1
            units.append((at, stop))
            at = stop
        markup = [''.join(tokens[a:b]) for a, b in units]
        if units and not has_words(markup[0]):
            return [markup[0], *whole(units[0][1], end)]
        if units and not has_words(markup[-1]):
            return [*whole(start, units[-1][0]), markup[-1]]
        elements = [tokens[a].startswith('<') and b > a + 1 for a, b in units]
        if units and all(is_element or not has_words(text) for is_element, text in zip(elements, markup)):
            found: list[str] = []
            for (a, b), text in zip(units, markup):
                found += [tokens[a], *whole(a + 1, b - 1), tokens[b - 1]] if b > a + 1 else [text]
            return found
        return [''.join(markup)]

    found: list[str] = []
    start = 0
    for index, token in enumerate(tokens):
        loose = token.startswith('<') and not re.match(r'<(br|wbr)\b', token) and index not in partner and index not in closing
        if loose:
            found += [*whole(start, index), token]
            start = index + 1
    return found + whole(start, len(tokens))


def translate(page: str, lookup) -> str:
    """Hands every text with its inline markup and every readable attribute to
    lookup() and puts the answer in its place."""
    out: list[str] = []
    run: list[str] = []
    preformatted = False

    def attributes(tag: str) -> str:
        if tag.startswith('<meta') and 'name="description"' not in tag:
            return tag
        return ATTRIBUTE.sub(lambda m: f'{m[1]}="{lookup(squeeze(m[2]))}"' if has_words(m[2]) else m[0], tag)

    def flush() -> None:
        for piece in pieces(run):
            if piece.startswith('<') and re.fullmatch(r'<[^>]+>', piece) or not has_words(piece):
                out.append(attributes(piece))
                continue
            lead = re.match(r'\s*', piece).group(0)
            tail = re.search(r'\s*$', piece).group(0)
            out.append(lead + lookup(piece.strip() if preformatted else squeeze(piece)) + tail)
        run.clear()

    for token in TOKEN.findall(page):
        name = re.match(r'</?([a-zA-Z][\w-]*)', token)
        if name and name[1].lower() in INLINE or not token.startswith('<'):
            run.append(token)
            continue
        flush()
        if name and name[1].lower() == 'pre':
            preformatted = not token.startswith('</')
        out.append(token if token.startswith(('<!--', '<script', '<style', '<!')) else attributes(token))
    flush()
    return ''.join(out)


def build() -> tuple[str, list[str], list[str]]:
    """English page, German texts without translation, unused table entries."""
    table = json.loads(TABLE.read_text(encoding='utf-8')) if TABLE.exists() else {'texts': {}, 'script': {}}
    texts, script = table['texts'], table['script']
    version = (APP / 'VERSION').read_text(encoding='utf-8').strip()
    missing: list[str] = []
    used: set[str] = set()

    def lookup(text: str) -> str:
        key = versioned(text)
        if key in texts:
            used.add(key)
            return texts[key].replace('{version}', version)
        if text not in missing:
            missing.append(text)
        return text

    page = SOURCE.read_text(encoding='utf-8')
    pictures = {m[2]: m[3] for m in PICTURE.finditer(TARGET.read_text(encoding='utf-8'))} if TARGET.exists() else {}
    german_pictures: dict[str, str] = {}

    def set_aside(match: re.Match) -> str:
        german_pictures[match[2]] = match[3]
        return match[1] + match[4]

    page = PICTURE.sub(set_aside, page)
    page = translate(page, lookup)
    page = PICTURE.sub(lambda m: m[1] + pictures.get(m[2], german_pictures[m[2]]) + m[4], page)
    for german, english in script.items():
        if german not in page:
            missing.append(f'script: {german}')
        page = page.replace(german, english)
    return page, missing, [text for text in texts if text not in used]


def write_manual() -> bool:
    """Writes manual.html. False when texts are missing or left over."""
    page, missing, unused = build()
    if missing or unused:
        return False
    TARGET.write_text(page, encoding='utf-8')
    return True


def manual_problems() -> list[str]:
    page, missing, unused = build()
    found = [f'manual.html: no translation in docs/manual/en.json: {text[:90]}' for text in missing]
    found += [f'docs/manual/en.json: no longer used: {text[:90]}' for text in unused]
    if not found and (not TARGET.exists() or TARGET.read_text(encoding='utf-8') != page):
        found.append('manual.html is out of date (python3 tools/build_english.py)')
    return found


# ---------------------------------------------------------------------------
# Texts of the interface
# ---------------------------------------------------------------------------

STRING = r"'((?:[^'\\\n]|\\.)*)'"
ENTRY = re.compile(r'^  %s: %s,' % (STRING, STRING), re.M)
CALL = re.compile(r"\b(?:tr|msg)\(\s*%s\s*\)" % STRING)
COUNT = re.compile(r"\bcount\([^;]*?,\s*%s,\s*%s\)" % (STRING, STRING))


def plain(literal: str) -> str:
    return re.sub(r'\\(.)', lambda m: {'n': '\n', 't': '\t'}.get(m[1], m[1]), literal)


def template_keys(source: str) -> list[str]:
    """Keys of tr`...` with {0}, {1} ... for the values."""
    def skip(at: int) -> int:
        """Position after the template that starts behind the backtick at `at`."""
        while source[at] != '`':
            if source[at] == '\\':
                at += 2
            elif source.startswith('${', at):
                at = value_end(at + 2)
            else:
                at += 1
        return at + 1

    def value_end(at: int) -> int:
        depth = 1
        while depth:
            if source[at] == '`':
                at = skip(at + 1)
                continue
            if source[at] in '\'"':
                quote, at = source[at], at + 1
                while source[at] != quote:
                    at += 2 if source[at] == '\\' else 1
            depth += {'{': 1, '}': -1}.get(source[at], 0)
            at += 1
        return at

    keys = []
    for match in re.finditer(r'\btr`', source):
        at, key, values = match.end(), '', 0
        while source[at] != '`':
            if source.startswith('${', at):
                key, values, at = key + '{%d}' % values, values + 1, value_end(at + 2)
            else:
                key, at = key + source[at], at + 1
        keys.append(key.strip())
    return keys


class PageTexts(HTMLParser):
    """Texts of index.html as js/i18n.js collects them."""

    def __init__(self) -> None:
        super().__init__()
        self.keys: list[str] = []
        self.open: list[tuple[str, bool]] = []

    def handle_starttag(self, tag: str, attributes: list) -> None:
        values = dict(attributes)
        if self.open:
            self.keys += [values[name].strip() for name in ('title', 'aria-label', 'placeholder') if values.get(name)]
        kept = bool(self.open and self.open[-1][1]) or values.get('translate') == 'no' or tag in ('script', 'style')
        if tag == 'body' or self.open and tag not in ('input', 'br', 'meta', 'link', 'img'):
            self.open.append((tag, kept))

    def handle_endtag(self, tag: str) -> None:
        if self.open and self.open[-1][0] == tag:
            self.open.pop()

    def handle_data(self, data: str) -> None:
        if self.open and not self.open[-1][1] and data.strip():
            self.keys.append(data.strip())


def interface_problems() -> list[str]:
    english = {plain(german): plain(text) for german, text in ENTRY.findall((APP / 'js/lang/en.js').read_text(encoding='utf-8'))}
    places: dict[str, str] = {'{0} %': 'js/i18n.js'}
    page = PageTexts()
    page.feed((APP / 'index.html').read_text(encoding='utf-8'))
    for key in page.keys:
        places.setdefault(key, 'index.html')
    for path in sorted((APP / 'js').rglob('*.js')):
        if path.name in ('i18n.js', 'en.js'):
            continue
        source, name = path.read_text(encoding='utf-8'), path.relative_to(APP).as_posix()
        found = [plain(text).strip() for text in CALL.findall(source)] + template_keys(source)
        found += ['{0} ' + plain(word) for pair in COUNT.findall(source) for word in pair]
        for key in found:
            places.setdefault(key, name)
    problems = [f'{name}: missing in js/lang/en.js: {key[:90]!r}' for key, name in places.items()
                if key not in english and LETTERS.search(re.sub(r'\{\d\}', '', key)) and key != 'Dromedraft']
    problems += [f'js/lang/en.js: no longer used: {key[:90]!r}' for key in english if key not in places]
    for key, text in english.items():
        if sorted(re.findall(r'\{\d\}', key)) != sorted(re.findall(r'\{\d\}', text)):
            problems.append(f'js/lang/en.js: other placeholders than in German: {key[:90]!r}')
    return problems


def main() -> int:
    if '--missing' in sys.argv:
        print(json.dumps(build()[1], ensure_ascii=False, indent=0))
        return 0
    if '--check' in sys.argv:
        found = interface_problems() + manual_problems()
        print('\n'.join(found) or 'English edition: OK')
        return 1 if found else 0
    if not write_manual():
        print('\n'.join(manual_problems()), file=sys.stderr)
        return 1
    print(f'manual.html: {TARGET.stat().st_size // 1024} KB')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
