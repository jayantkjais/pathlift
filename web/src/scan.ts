import { parseCss } from './parse-css.ts';
import { lineFinder, parseHtml, type Occurrence } from './parse-html.ts';
import type { Config, Page, Reference, Scan, Site, SiteFile } from './types.ts';

const HTML = /\.html?$/i;
const CSS = /\.css$/i;
const WEB_SCHEME = /^https?:$/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const ENCODED_SEPARATOR = /%(?:00|2f|5c)/i;
const ENCODED_DOT = /(?:^|\/)(?:%2e(?:%2e|\.)?|\.%2e)(?=\/|$)/i;
const DOT_SEGMENT = /(?:^|\/)\.{1,2}(?=\/|$)/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const LIMITS = {
  files: 100000,
  filePath: 4096,
  document: 8 * 1024 * 1024,
  text: 48 * 1024 * 1024,
  references: 150000,
  anchors: 200000,
  url: 16384,
  expandedUrls: 48 * 1024 * 1024,
};

type Deployment = {
  url: URL;
  prefix: string;
  clean: boolean;
};

type Document = {
  path: string;
  occurrences: Occurrence[];
  base?: Occurrence;
  error?: Reference;
};

type CaseIndex = Map<string, string | false>;

function limit(message: string): never {
  throw new Error(message + ' Select a smaller build or split it into sections.');
}

function urlText(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 32) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 32) end--;
  return raw.slice(start, end).replace(/[\t\r\n]/g, '');
}

function beforeSearch(url: string): string {
  const end = url.search(/[?#]/);
  return end < 0 ? url : url.slice(0, end);
}

function safeEncodedPath(path: string): boolean {
  return (
    !path.includes('\\') &&
    !CONTROL.test(path) &&
    !ENCODED_SEPARATOR.test(path) &&
    !ENCODED_DOT.test(path)
  );
}

function safePath(path: string): boolean {
  return (
    !path.includes('\\') && !path.includes('//') && !CONTROL.test(path) && !DOT_SEGMENT.test(path)
  );
}

function encodePath(path: string): string {
  return path
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /['()]/g,
        (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase()
      )
    )
    .join('/');
}

function deploymentFor(config: Config): Deployment {
  try {
    if (config.url.length > LIMITS.url || !safeEncodedPath(config.url) || /[?#]/.test(config.url)) {
      throw new Error();
    }
    const url = new URL(config.url);
    const prefix = decodeURIComponent(url.pathname);
    if (
      !WEB_SCHEME.test(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.endsWith('/') ||
      !safeEncodedPath(url.pathname) ||
      !safePath(prefix)
    ) {
      throw new Error();
    }
    return { url, prefix, clean: config.clean };
  } catch {
    throw new Error('Enter a valid HTTP or HTTPS deployment directory.');
  }
}

function localPath(path: string, prefix: string): string | undefined {
  if (prefix !== '/' && path === prefix.slice(0, -1)) return '';
  if (!path.startsWith(prefix)) return undefined;
  return path.slice(prefix.length);
}

function candidates(path: string, clean: boolean): string[] {
  if (!path || path.endsWith('/')) return [path + 'index.html'];
  const result = [path, path + '/index.html'];
  const basename = path.slice(path.lastIndexOf('/') + 1);
  if (clean && basename.indexOf('.', 1) === -1) result.push(path + '.html');
  return result;
}

function decodedPath(pathname: string): string | undefined {
  if (!pathname.startsWith('/') || /[?#]/.test(pathname) || !safeEncodedPath(pathname))
    return undefined;
  try {
    const path = decodeURIComponent(pathname);
    return safePath(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function firstExisting(files: Map<string, SiteFile>, paths: string[]): string | undefined {
  return paths.find((path) => files.has(path));
}

/** Match an encoded deployment pathname to a file in the selected build. */
export function resolvePath(
  files: Map<string, SiteFile>,
  pathname: string,
  config: Config
): string | undefined {
  const deployment = deploymentFor(config);
  const path = decodedPath(pathname);
  if (path === undefined) return undefined;
  const relative = localPath(path, deployment.prefix);
  return relative === undefined
    ? undefined
    : firstExisting(files, candidates(relative, deployment.clean));
}

function indexCase(index: CaseIndex, original: string): void {
  const folded = original.toLowerCase();
  index.set(folded, index.has(folded) ? false : original);
}

function singleCaseMatch(index: CaseIndex, names: string[]): string | undefined {
  let match: string | undefined;
  for (const name of names) {
    const candidate = index.get(name.toLowerCase());
    if (candidate === false) return undefined;
    if (candidate === undefined) continue;
    if (match !== undefined && match !== candidate) return undefined;
    match = candidate;
  }
  return match;
}

function diagnostic(source: string, occurrence: Occurrence, reason: string): Reference {
  return {
    source,
    line: occurrence.line,
    attr: occurrence.attr,
    raw: occurrence.raw,
    pathname: '',
    hash: '',
    reason,
  };
}

function selectedBase(documentUrl: URL, base: Occurrence): URL | undefined {
  const value = urlText(base.raw);
  if (value.length > LIMITS.url) limit('A base URL is too long to scan.');
  try {
    const result = new URL(value, documentUrl);
    if (
      !WEB_SCHEME.test(result.protocol) ||
      result.username ||
      result.password ||
      !safeEncodedPath(beforeSearch(value)) ||
      decodedPath(result.pathname) === undefined
    )
      return undefined;
    decodeURIComponent(result.hash);
    return result;
  } catch {
    return undefined;
  }
}

function revisionCandidate(path: string, prefix: string): string {
  if (path.toLowerCase() === prefix.slice(0, -1).toLowerCase()) return '';
  if (path.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase())
    return path.slice(prefix.length);
  return path.slice(1);
}

function anchorExists(page: Page, anchor: string): boolean {
  // HTML falls back to the top of the document for empty fragments and #top.
  return anchor === '' || anchor.toLowerCase() === 'top' || page.anchors.has(anchor);
}

function lookupDocuments(site: Site): {
  documents: Document[];
  pages: Map<string, Page>;
  fileCase: CaseIndex;
} {
  const documents: Document[] = [];
  const pages = new Map<string, Page>();
  const fileCase: CaseIndex = new Map();
  let textSize = 0;
  let occurrenceCount = 0;
  let anchors = 0;
  if (site.files.size > LIMITS.files) limit('The build contains too many files to scan.');

  for (const [path, file] of site.files) {
    if (path.length > LIMITS.filePath) limit('A build filename is too long to scan.');
    if (
      !path ||
      path.startsWith('/') ||
      path.endsWith('/') ||
      !safePath(path) ||
      /[\ud800-\udfff]/u.test(path)
    ) {
      throw new Error('The selection contains an invalid build filename.');
    }
    indexCase(fileCase, path);
    const html = HTML.test(path);
    if (!html && !CSS.test(path)) continue;
    if (file.readError || file.text === undefined) {
      const kind = html ? 'HTML' : 'CSS';
      documents.push({
        path,
        occurrences: [],
        error: diagnostic(
          path,
          { line: 1, attr: kind, raw: file.readError ?? '' },
          'Unreadable ' + kind
        ),
      });
      continue;
    }

    const text = file.text;
    textSize += text.length;
    if (text.length > LIMITS.document) limit('An HTML or CSS file is too large to scan.');
    if (textSize > LIMITS.text) limit('The build contains too much HTML and CSS to scan.');

    const occurrences: Occurrence[] = [];
    const emit = (occurrence: Occurrence) => {
      if (++occurrenceCount > LIMITS.references)
        limit('The build contains too many references to scan.');
      occurrences.push(occurrence);
    };
    if (html) {
      const { page, base } = parseHtml(text, emit, () => {
        if (++anchors > LIMITS.anchors) limit('The build contains too many anchors to scan.');
      });
      pages.set(path, page);
      documents.push({ path, occurrences, base });
    } else {
      const lineAt = lineFinder(text);
      parseCss(text, (raw, offset, kind) =>
        emit({ line: lineAt(offset), attr: 'CSS ' + kind, raw, css: true })
      );
      documents.push({ path, occurrences });
    }
  }
  return { documents, pages, fileCase };
}

export function scan(site: Site, config: Config): Scan {
  const deployment = deploymentFor(config);
  const { documents, pages, fileCase } = lookupDocuments(site);
  const anchorCases = new Map<string, CaseIndex>();
  const refs: Reference[] = [];
  let expandedUrls = 0;
  let skipped = 0;

  function countExpandedUrl(url: string): string {
    expandedUrls += url.length;
    if (expandedUrls > LIMITS.expandedUrls) limit('The resolved URLs are too large to scan.');
    return url;
  }

  const lookup = (relative: string) =>
    firstExisting(site.files, candidates(relative, deployment.clean));

  function caseCorrectedAnchor(target: string, page: Page, fragment: string): string | undefined {
    let index = anchorCases.get(target);
    if (!index) {
      index = new Map();
      for (const original of page.anchors) indexCase(index, original);
      anchorCases.set(target, index);
    }
    return singleCaseMatch(index, [fragment]);
  }

  function verifiedFix(
    base: URL,
    original: URL,
    relative: string,
    target: string | undefined,
    fragment: string,
    hash: string
  ): string | undefined {
    if (
      target === undefined ||
      relative.startsWith('/') ||
      !safePath(relative) ||
      lookup(relative) !== target
    ) {
      return undefined;
    }
    const page = pages.get(target);
    if (site.files.get(target)?.readError || (HTML.test(target) && !page)) return undefined;
    if ((fragment && !page) || (page && !anchorExists(page, fragment))) return undefined;
    const origin = base.origin === deployment.url.origin ? '' : deployment.url.origin;
    return countExpandedUrl(
      origin + deployment.url.pathname + encodePath(relative) + original.search + hash
    );
  }

  for (const document of documents) {
    const source = document.path;
    if (document.error) {
      refs.push(document.error);
      continue;
    }
    const documentUrl = new URL(deployment.url.href + encodePath(source));
    let base = documentUrl;
    if (document.base) {
      const selected = selectedBase(documentUrl, document.base);
      if (!selected) {
        refs.push(diagnostic(source, document.base, 'Invalid base URL'));
        continue;
      }
      base = selected;
    }

    for (const occurrence of document.occurrences) {
      const value = urlText(occurrence.raw);
      if (!value) continue;
      const scheme = SCHEME.exec(value)?.[0];
      if (
        (scheme && !WEB_SCHEME.test(scheme)) ||
        (!config.knownOrigin && (scheme || value.startsWith('//'))) ||
        (occurrence.css && value.startsWith('#'))
      ) {
        skipped++;
        continue;
      }
      if (value.length > LIMITS.url) limit('A local reference is too long to scan.');

      let url: URL;
      try {
        url = new URL(value, base);
      } catch {
        refs.push(diagnostic(source, occurrence, 'Invalid URL'));
        continue;
      }
      countExpandedUrl(url.href);
      if (url.origin !== deployment.url.origin) {
        skipped++;
        continue;
      }
      if (url.username || url.password) {
        refs.push(diagnostic(source, occurrence, 'Invalid URL'));
        continue;
      }

      let path: string;
      let hash: string;
      let fragment: string;
      let directive: string;
      try {
        path = decodeURIComponent(url.pathname);
        const encodedHash = url.hash.slice(1);
        hash = decodeURIComponent(encodedHash);
        const directiveStart = encodedHash.indexOf(':~:');
        fragment =
          directiveStart === -1 ? hash : decodeURIComponent(encodedHash.slice(0, directiveStart));
        directive = directiveStart === -1 ? '' : encodedHash.slice(directiveStart);
      } catch {
        refs.push(diagnostic(source, occurrence, 'Invalid URL'));
        continue;
      }
      if (
        !safeEncodedPath(beforeSearch(value)) ||
        !safeEncodedPath(url.pathname) ||
        !safePath(path)
      ) {
        refs.push(diagnostic(source, occurrence, 'Unsupported path'));
        continue;
      }

      const ref: Reference = {
        source,
        line: occurrence.line,
        attr: occurrence.attr,
        raw: occurrence.raw,
        pathname: url.pathname,
        hash,
      };
      if (occurrence.kind) ref.kind = occurrence.kind;
      refs.push(ref);
      const relative = localPath(path, deployment.prefix);
      if (relative === undefined) {
        const candidate = revisionCandidate(path, deployment.prefix);
        ref.reason = 'Outside deployment path';
        ref.fix = verifiedFix(base, url, candidate, lookup(candidate), fragment, url.hash);
        continue;
      }

      const names = candidates(relative, deployment.clean);
      const target = firstExisting(site.files, names);
      if (target === undefined) {
        const match = singleCaseMatch(fileCase, names);
        ref.reason = match === undefined ? 'File not found' : 'Filename case';
        if (match !== undefined) ref.fix = verifiedFix(base, url, match, match, fragment, url.hash);
        continue;
      }

      ref.target = target;
      if (!HTML.test(target) && !CSS.test(target) && site.files.get(target)?.readError) {
        ref.reason = 'Unreadable file';
        continue;
      }
      const page = pages.get(target);
      if (page && !anchorExists(page, fragment)) {
        ref.reason = 'Anchor not found';
        const corrected = caseCorrectedAnchor(target, page, fragment);
        if (corrected !== undefined) {
          ref.fix = verifiedFix(
            base,
            url,
            relative,
            target,
            corrected,
            '#' + encodeURIComponent(corrected) + directive
          );
        }
      }
    }
  }

  const notes = pages.size === 0 ? ['No readable HTML pages were found in this build.'] : [];
  return { pages, refs, skipped, notes };
}
