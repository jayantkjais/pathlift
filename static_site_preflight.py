#!/usr/bin/env python3
"""Offline checks for links and assets in generated HTML."""

import argparse
from dataclasses import dataclass, field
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


def inspect_site(root, base_path='/', clean_urls=False):
    """Return a list of diagnostics (relative path, line, message).

    Raises OSError or ValueError for an invalid or unreadable site directory.
    """
    root = Path(root)
    base_path = normalize_base(base_path)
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
            if path.is_symlink() or not path.is_file():
                continue
            relative = path.relative_to(root).as_posix()
            files[relative] = path
            case_index.setdefault(relative.casefold(), []).append(relative)

    pages = {}
    diagnostics = []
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
            diagnostics.append((name, 1, 'cannot parse HTML: {}'.format(error)))

    encoded_base = quote(base_path, safe='/')
    for name, page in pages.items():
        document_url = ORIGIN + encoded_base + quote(name, safe='/')
        for line, tag, attr, raw in page.references:
            reference = raw.strip()
            if not reference:
                continue
            try:
                parsed_reference = urlsplit(reference)
                if parsed_reference.scheme or parsed_reference.netloc:
                    continue
                url = urlsplit(urljoin(document_url, reference))
                if url.scheme not in ('http', 'https') or url.netloc.lower() != 'static-site-preflight.invalid':
                    continue
                path = decode_component(url.path)
                fragment = decode_component(url.fragment)
            except (ValueError, UnicodeError):
                diagnostics.append((name, line, '{} {} has an invalid URL or UTF-8 escape: {!r}'.format(tag, attr, raw)))
                continue

            if base_path != '/' and path == base_path[:-1]:
                relative = ''
            elif path.startswith(base_path):
                relative = path[len(base_path):]
            else:
                diagnostics.append((name, line, '{} {} is outside base path {}: {!r}'.format(tag, attr, base_path, raw)))
                continue

            # Reject decoded dot segments instead of resolving them through the filesystem.
            parts = relative.split('/')
            if any(part in ('.', '..') for part in parts) or '\\' in relative or '\x00' in relative:
                diagnostics.append((name, line, '{} {} has an unsupported local path: {!r}'.format(tag, attr, raw)))
                continue
            candidates = [relative] if relative and not relative.endswith('/') else []
            candidates.append(relative.rstrip('/') + '/index.html' if relative else 'index.html')
            if clean_urls and relative and not relative.endswith('/') and not Path(relative).suffix:
                candidates.append(relative + '.html')
            target = next((candidate for candidate in candidates if candidate in files), None)
            if target is None:
                message = '{} {} points to a missing local file: {!r}'.format(tag, attr, raw)
                case_matches = [match for candidate in candidates
                                for match in case_index.get(candidate.casefold(), [])]
                if len(case_matches) == 1:
                    message += ' (matching file on disk: {!r})'.format(case_matches[0])
                diagnostics.append((name, line, message))
            elif fragment and target in pages and fragment not in pages[target].anchors:
                diagnostics.append((name, line, '{} {} points to a missing anchor in {}: {!r}'.format(tag, attr, target, fragment)))
    return diagnostics


def main(argv=None):
    parser = argparse.ArgumentParser(description='Check local links and assets in generated static HTML.')
    parser.add_argument('directory', help='generated site directory')
    parser.add_argument('--base-path', default='/', help='deployment path prefix, e.g. /school/')
    parser.add_argument('--clean-urls', action='store_true', help='also resolve extensionless paths to .html files')
    parser.add_argument('--json', action='store_true', help='emit a JSON report for build tools')
    args = parser.parse_args(argv)
    try:
        diagnostics = inspect_site(args.directory, args.base_path, args.clean_urls)
    except (OSError, ValueError) as error:
        print('static-site-preflight: {}'.format(error), file=sys.stderr)
        return 2
    if args.json:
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
