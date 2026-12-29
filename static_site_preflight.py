#!/usr/bin/env python3
"""Offline checks for links and assets in generated HTML."""

import argparse
from dataclasses import dataclass, field
from html import escape
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import quote, unquote_to_bytes, urljoin, urlsplit

ORIGIN = 'https://static-site-preflight.invalid'
ATTRIBUTES = {
    'a': ('href',), 'link': ('href',), 'script': ('src',), 'img': ('src',),
    'source': ('src',), 'iframe': ('src',), 'audio': ('src',),
    'video': ('src', 'poster'), 'area': ('href',), 'object': ('data',),
    'track': ('src',),
}
BAD_PERCENT = re.compile(r'%(?![0-9a-fA-F]{2})')
IMAGE_ATTRIBUTES = {'img': 'srcset', 'source': 'srcset', 'link': 'imagesrcset'}
ASCII_SPACE = '\t\n\f\r '
SRCSET_URL = re.compile(r'[^\t\n\f\r ]+')


@dataclass
class Page:
    anchors: set = field(default_factory=set)
    references: list = field(default_factory=list)
    base: tuple = None


def image_candidates(value):
    """Extract candidate URLs while keeping commas inside URL tokens."""
    position = 0
    while position < len(value):
        if value[position] in ASCII_SPACE + ',':
            position += 1
            continue
        match = SRCSET_URL.match(value, position)
        url = match.group()
        yield url.rstrip(',')
        position = match.end()
        if url.endswith(','):
            continue
        in_parentheses = False
        while position < len(value):
            character = value[position]
            position += 1
            if character == '(':
                in_parentheses = True
            elif character == ')':
                in_parentheses = False
            elif character == ',' and not in_parentheses:
                break


class DocumentParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.page = Page()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if attrs.get('id'):
            self.page.anchors.add(attrs['id'])
        if tag == 'a' and attrs.get('name'):
            self.page.anchors.add(attrs['name'])
        line = self.getpos()[0]
        if tag == 'base' and 'href' in attrs and self.page.base is None:
            self.page.base = (line, (attrs['href'] or '').strip())
        for attr in ATTRIBUTES.get(tag, ()):
            if attrs.get(attr):
                self.page.references.append((line, tag, attr, attrs[attr]))
        candidates = IMAGE_ATTRIBUTES.get(tag)
        if candidates and attrs.get(candidates):
            self.page.references.extend((line, tag, candidates, url)
                                        for url in image_candidates(attrs[candidates]))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)


def normalize_base(base):
    if (not base.startswith('/') or base.startswith('//') or '?' in base or '#' in base
            or '%' in base or '\\' in base or any(part in ('.', '..') for part in base.split('/'))
            or '//' in base):
        raise ValueError('base path must be an absolute URL path without dot segments, escapes, query, or fragment')
    return base.rstrip('/') + '/' if base != '/' else '/'


def decode_component(value):
    if BAD_PERCENT.search(value):
        raise ValueError('invalid percent escape')
    return unquote_to_bytes(value).decode('utf-8', errors='strict')


def origin_key(url):
    """Compare browser-style origins, accounting for explicit default ports."""
    if url.scheme not in ('http', 'https') or not url.hostname:
        return None
    return (url.scheme, url.hostname.lower(),
            url.port if url.port is not None else (443 if url.scheme == 'https' else 80))


def parse_origin(value):
    if not isinstance(value, str) or re.search(r'[\s\\?#\x00-\x1f\x7f]', value):
        raise ValueError('origin must be an HTTP(S) origin without a path, credentials, query or fragment')
    parsed = urlsplit(value)
    if (not origin_key(parsed) or parsed.username is not None or parsed.password is not None
            or parsed.path not in ('', '/') or parsed.netloc.endswith(':')):
        raise ValueError('origin must be an HTTP(S) origin without a path, credentials, query or fragment')
    return value.rstrip('/')


def is_appledouble(path):
    """Distinguish macOS metadata on exFAT from a genuine page named ._*.html."""
    if not path.name.startswith('._'):
        return False
    with path.open('rb') as handle:
        header = handle.read(8)
    return header in (b'\x00\x05\x16\x07\x00\x01\x00\x00', b'\x00\x05\x16\x07\x00\x02\x00\x00')


def paths_for(relative, clean_urls):
    """Check actual filenames before trying directory or extensionless mappings."""
    paths = [relative] if relative and not relative.endswith('/') else []
    paths.append(relative.rstrip('/') + '/index.html' if relative else 'index.html')
    if clean_urls and relative and not relative.endswith('/') and not Path(relative).suffix:
        paths.append(relative + '.html')
    return paths


def suggestion(url, candidate, base, fragment, pages, files, clean_urls):
    """Only suggest a path that resolves here, including its decoded fragment."""
    # Exclude untrusted path syntax and ambiguous directory listings.
    if (not candidate or any(part in ('.', '..') for part in candidate.split('/'))
            or candidate.startswith('/') or '\\' in candidate or '\x00' in candidate):
        return None
    target = next((name for name in paths_for(candidate, clean_urls) if name in files), None)
    if target is None:
        return None
    if fragment and (target not in pages or fragment not in pages[target].anchors):
        return None
    if target.lower().endswith(('.html', '.htm')) and target not in pages:
        return None
    return (quote(base + candidate, safe='/') +
            ('?' + url.query if url.query else '') +
            ('#' + url.fragment if url.fragment else ''))


def inspect_site(root, base_path='/', clean_urls=False, origin=None, *, details=None):
    """Return a list of diagnostics (relative path, line, message).

    If details is a mapping, populate it with optional guidance keyed by
    diagnostic index. Plain text and JSON consumers keep the same interface.
    Raises OSError or ValueError for an invalid or unreadable site directory.
    """
    root = Path(root)
    base_path = normalize_base(base_path)
    site = ORIGIN if origin is None else parse_origin(origin)
    expected_origin = origin_key(urlsplit(site))
    if root.is_symlink() or not root.is_dir():
        raise ValueError('site directory must exist and must not be a symlink')

    files = {}
    case_index = {}
    def onerror(error):
        raise error
    for directory, dirs, names in os.walk(root, followlinks=False, onerror=onerror):
        dirs[:] = sorted(name for name in dirs if not (Path(directory) / name).is_symlink())
        for name in sorted(names):
            path = Path(directory) / name
            if path.is_symlink() or not path.is_file() or is_appledouble(path):
                continue
            relative = path.relative_to(root).as_posix()
            files[relative] = path
            case_index.setdefault(relative.casefold(), []).append(relative)

    pages = {}
    diagnostics = []

    def flag(file, line, message, reason, attribute='', original='', fix=None):
        if details is not None:
            details[len(diagnostics)] = (reason, attribute, original, fix)
        diagnostics.append((file, line, message))

    for name, path in sorted(files.items()):
        if not name.lower().endswith(('.html', '.htm')):
            continue
        try:
            content = path.read_text(encoding='utf-8')
            parser = DocumentParser()
            parser.feed(content)
            parser.close()
            pages[name] = parser.page
        except (OSError, UnicodeError, ValueError) as error:
            flag(name, 1, 'cannot parse HTML: {}'.format(error), 'Unreadable HTML')

    encoded_base = quote(base_path, safe='/')
    for name, page in pages.items():
        document_url = site + encoded_base + quote(name, safe='/')
        if page.base:
            base_line, raw_base = page.base
            try:
                selected = urlsplit(urljoin(document_url, raw_base))
                if (not origin_key(selected) or '\\' in raw_base or
                        selected.username is not None or selected.password is not None):
                    raise ValueError('unsupported base')
                decoded = decode_component(selected.path)
                if any(part in ('.', '..') for part in decoded.split('/')) or '\\' in decoded or '\0' in decoded:
                    raise ValueError('unsupported encoded base')
                document_url = selected.geturl()
            except (ValueError, UnicodeError):
                flag(name, base_line, 'invalid or unsupported base href: {!r}'.format(raw_base),
                     'Invalid base URL', 'base[href]', raw_base)
                # A broken base should not cause a cascade of misleading failures.
                continue
        for line, tag, attr, raw in page.references:
            reference = raw.strip()
            if not reference:
                continue
            attribute = '{}[{}]'.format(tag, attr)
            try:
                parsed_reference = urlsplit(reference)
                if (parsed_reference.scheme or parsed_reference.netloc) and origin is None:
                    continue
                url = urlsplit(urljoin(document_url, reference))
                if origin_key(url) != expected_origin:
                    continue
                path = decode_component(url.path)
                fragment = decode_component(url.fragment)
            except (ValueError, UnicodeError):
                flag(name, line, '{} {} has an invalid URL or UTF-8 escape: {!r}'.format(tag, attr, raw),
                     'Invalid URL', attribute, raw)
                continue

            if base_path != '/' and path == base_path[:-1]:
                relative = ''
            elif path.startswith(base_path):
                relative = path[len(base_path):]
            else:
                candidate = path[1:] if path.startswith('/') else path
                fix = suggestion(url, candidate, base_path, fragment, pages, files, clean_urls)
                flag(name, line, '{} {} is outside base path {}: {!r}'.format(tag, attr, base_path, raw),
                     'Outside deployment path', attribute, raw, fix)
                continue

            # Reject decoded dot segments instead of resolving them through the filesystem.
            parts = relative.split('/')
            if any(part in ('.', '..') for part in parts) or '\\' in relative or '\x00' in relative:
                flag(name, line, '{} {} has an unsupported local path: {!r}'.format(tag, attr, raw),
                     'Unsupported path', attribute, raw)
                continue
            candidates = paths_for(relative, clean_urls)
            target = next((candidate for candidate in candidates if candidate in files), None)
            if target is None:
                message = '{} {} points to a missing local file: {!r}'.format(tag, attr, raw)
                case_matches = [match for candidate in candidates
                                for match in case_index.get(candidate.casefold(), [])]
                reason, fix = 'File not found', None
                if len(case_matches) == 1:
                    target_case = case_matches[0]
                    message += ' (matching file on disk: {!r})'.format(target_case)
                    reason = 'Filename case'
                    fix = suggestion(url, target_case, base_path, fragment, pages, files, clean_urls)
                flag(name, line, message, reason, attribute, raw, fix)
            elif fragment and target in pages and fragment not in pages[target].anchors:
                matching = [key for key in pages[target].anchors if key.casefold() == fragment.casefold()]
                fix = None
                if len(matching) == 1:
                    corrected = url._replace(fragment=quote(matching[0], safe=''))
                    fix = suggestion(corrected, target, base_path, matching[0], pages, files, clean_urls)
                flag(name, line, '{} {} points to a missing anchor in {}: {!r}'.format(tag, attr, target, fragment),
                     'Anchor not found', attribute, raw, fix)
    return diagnostics


REMEDIES = {
    'Outside deployment path': 'Check the published prefix and verify that the build contains this asset.',
    'Filename case': 'Use the exact casing of the file on disk and check the fragment as well.',
    'Anchor not found': 'Choose an existing id or add a stable anchor to the destination page.',
    'File not found': 'Check the build output and the path relative to the current page.',
    'Invalid base URL': 'Correct the first base href. Other links on this page were skipped.',
    'Invalid URL': 'Check the port and UTF-8 percent escapes in this URL.',
    'Unsupported path': 'Replace ambiguous path segments with a direct URL to the asset.',
    'Unreadable HTML': 'Verify read permissions and UTF-8 encoding, then rebuild.',
}


def issue_row(index, line, message, context):
    reason, attr, old, fix = context or ('Check reference', '', '', None)
    if fix:
        body = (f'<div class="location"><span>Current</span><code>{escape(old)}</code></div>'
                f'<div class="location proposed"><span>Resolves</span><code>{escape(fix)}</code></div>')
    else:
        guidance = REMEDIES.get(reason)
        body = '<code>' + escape(message) + '</code>'
        if guidance:
            body += '<p class="hint">' + guidance + '</p>'
    return (f'<li id="issue-{index}" tabindex="-1"><div class="ref">'
            f'<a href="#issue-{index}">Line {line}</a><code>{escape(attr)}</code></div>'
            f'<div class="action"><h2>{escape(reason)}</h2>{body}</div></li>')


REPORT_STYLE = """
:root {
 color-scheme: light dark;
 --bg:#f2f5f8; --paper:#fff; --text:#162638; --quiet:#546379; --line:#d7dfe9;
 --bad:#9f410f; --bad-bg:#fff6ec; --good:#135346; --good-bg:#e2f5ed;
 --ink:#103366; --signal:#c2e77f; --focus:#255cbc; --mono:ui-monospace,Menlo,Consolas,monospace;
}
@media(prefers-color-scheme:dark) {
 :root {
  --bg:#111826; --paper:#182334; --text:#f2f5fc; --quiet:#b2bfd0; --line:#354359;
  --bad:#ffc49f; --bad-bg:#3b2e2a; --good:#9fe9d1; --good-bg:#143933; --ink:#142b50; --focus:#b7ceff;
 }
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:400 1rem/1.5 system-ui,sans-serif}
main{margin:auto;max-width:1210px;padding:clamp(16px,4vw,54px);overflow-wrap:anywhere}
h1,h2,p,ul{margin:0}
header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:18px 28px;
 background:var(--ink);color:#fff;border-radius:10px 10px 0 0;padding:24px 30px}
h1{display:flex;align-items:center;gap:14px;font-size:clamp(1.14rem,2.4vw,1.54rem);line-height:1.2;letter-spacing:-.035em}
svg{flex:none;width:42px;height:42px}
header p{font-size:.84rem;color:#c6d6e9;max-width:100%}
header code{display:block;color:white;margin-top:.18rem;font-weight:540;font-size:.96rem}
code,.ref a{font:450 .91rem/1.55 var(--mono);overflow-wrap:anywhere}
a{color:inherit;text-underline-offset:3px}
a:hover{color:var(--focus)}
a:focus-visible,summary:focus-visible,.control:focus-within{outline:3px solid var(--focus);outline-offset:-3px}
.stats{display:flex;flex-wrap:wrap;gap:8px 19px;align-items:center;background:var(--paper);padding:18px 30px;
 border:1px solid var(--line);border-top:0;border-radius:0 0 10px 10px}
.stats span,.ref code,.hint,footer{font-size:.88rem;color:var(--quiet)}
strong{font-size:1.04rem}
.control{display:flex;align-items:center;gap:9px;cursor:pointer;font-size:.9rem;padding:8px 0;margin-left:auto}
.control input{margin:0;accent-color:var(--focus);width:17px;height:17px}
section{margin-top:30px}
details{margin-top:14px;border:1px solid var(--line);border-radius:9px;background:var(--paper)}
summary{cursor:pointer;list-style-position:inside;min-height:48px;padding:15px 26px;font-weight:640}
summary::marker{color:var(--quiet)}
summary code{font-size:1rem;font-weight:600;margin-left:6px}
summary small{display:inline-block;color:var(--quiet);font-weight:430;margin-left:15px}
ul{list-style:none;padding:0}
li{display:grid;grid-template-columns:minmax(104px,19%) minmax(0,1fr);padding:22px 28px;gap:20px;border-top:1px solid var(--line)}
li:target{outline:2px solid var(--focus);outline-offset:-2px}
.ref code{display:block;margin-top:6px}
.ref a{font-weight:550}
h2{font-size:1.06rem;letter-spacing:-.016em;line-height:1.45;font-weight:610;margin-bottom:10px}
.location{display:flex;align-items:baseline;gap:3px 18px;flex-wrap:wrap;padding:8px 13px;
 background:var(--bad-bg);color:var(--bad);border-radius:5px 5px 0 0}
.location span{font-size:.865rem;min-width:68px}
.proposed{background:var(--good-bg);color:var(--good);border-radius:0 0 5px 5px}
.proposed code{font-weight:620;user-select:all}
.hint{margin-top:8px}
footer{margin-top:24px;display:flex;gap:14px;flex-wrap:wrap;justify-content:space-between}
footer p{max-width:77ch}
main:has(#hide:checked) .location:not(.proposed){display:none}
@supports not selector(:has(input:checked)){.control{display:none}}
@media(max-width:670px){
 main{padding:14px}
 header,.stats,summary,li{padding:16px}
 header{gap:12px}
 h1{gap:9px}
 svg{width:33px;height:33px}
 .stats{gap:5px 14px}
 .control{margin:0}
 section{margin-top:18px}
 summary code{font-size:.9rem}
 li{display:block}
 .ref{display:flex;align-items:baseline;gap:5px 14px;flex-wrap:wrap;margin-bottom:6px}
 .ref code{margin:0}
 .location{display:grid;gap:2px;padding:8px 10px}
 .location code{font-size:.86rem}
 .action>code{font-size:.85rem}
}
@media print {
 :root{color-scheme:light;--text:#111;--paper:white;--bg:white;--quiet:#333;--bad:#222;--good:#222;--ink:white}
 header,header p,header code{color:black}
 .control,footer a{display:none}
 li,summary{break-inside:avoid}
}
"""


def html_report(diagnostics, base_path='/', origin=None, details=None):
    """Render a self-contained report. Only a locally resolvable replacement is labelled as such."""
    groups = {}
    resolved = 0
    for i, (file, line, message) in enumerate(diagnostics):
        context = details.get(i) if details else None
        if context and context[3]:
            resolved += 1
        groups.setdefault(file, []).append(issue_row(i + 1, line, message, context))
    destination = escape((origin or '').rstrip('/') + normalize_base(base_path))
    count = len(diagnostics)
    headline = ('1 issue to fix' if count == 1 else f'{count} issues to fix') if count else 'No issues found'
    pages = len(groups)
    hint = '1 affected page' if pages == 1 else f'{pages} affected pages'
    switch = ('<label class="control"><input type="checkbox" id="hide">Hide original paths</label>'
              if resolved else '')
    blocks = []
    for file, items in groups.items():
        total = '1 reference' if len(items) == 1 else f'{len(items)} references'
        blocks.append(f'<details open><summary><code>{escape(file)}</code><small>{total}</small></summary>'
                      + '<ul>' + ''.join(items) + '</ul></details>')
    body = ''.join(blocks) or '<p>All checked references resolve in the build directory.</p>'
    note = ('Click a suggested path to select it for copying. Each suggestion points to a file in this build. '
            if resolved else '')
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{headline} · Static Site Preflight</title>
<style>{REPORT_STYLE}</style></head>
<body><main id="top">
<header><h1><svg aria-hidden="true" viewBox="0 0 48 48" fill="none"><path d="M3 12h29v31H3z" stroke="#e0eaff" stroke-width="3"/><path d="M10 27l8 8L44 6" stroke="#c2e77f" stroke-width="6"/><path d="M28 6h16v15" stroke="#c2e77f" stroke-width="4"/></svg>Static Site Preflight</h1>
<p>Deployment path<code>{destination}</code></p></header>
<div class="stats"><strong>{headline}</strong><span>{hint}</span>{switch}</div>
<section aria-label="Checks by source file">{body}</section>
<footer><p>{note}Line numbers refer to the generated HTML. No external requests were made.</p>
<a href="#top">Top ↑</a></footer>
</main></body></html>"""


def main(argv=None):
    parser = argparse.ArgumentParser(description='Check local links and assets in generated static HTML.')
    parser.add_argument('directory', help='generated site directory')
    parser.add_argument('--base-path', default='/', help='deployment path prefix, e.g. /school/')
    parser.add_argument('--origin', help='also check absolute links on this HTTP(S) origin, e.g. https://example.com')
    parser.add_argument('--clean-urls', action='store_true', help='also resolve extensionless paths to .html files')
    output = parser.add_mutually_exclusive_group()
    output.add_argument('--html', action='store_true', help='emit an offline report grouped by page')
    output.add_argument('--json', action='store_true', help='emit a JSON report for build tools')
    args = parser.parse_args(argv)
    details = {} if args.html else None
    try:
        diagnostics = inspect_site(args.directory, args.base_path, args.clean_urls, origin=args.origin, details=details)
    except (OSError, ValueError) as error:
        print('static-site-preflight: {}'.format(error), file=sys.stderr)
        return 2
    if args.html:
        print(html_report(diagnostics, args.base_path, args.origin, details))
    elif args.json:
        print(json.dumps({'ok': not diagnostics, 'issues': [
            {'file': name, 'line': line, 'message': message}
            for name, line, message in diagnostics
        ]}, indent=2))
    else:
        for name, line, message in diagnostics:
            print('{}:{}: {}'.format(name, line, message))
        print('{} issue(s) found'.format(len(diagnostics)))
    return 1 if diagnostics else 0


if __name__ == '__main__':
    sys.exit(main())
