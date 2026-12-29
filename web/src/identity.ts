import type { Build, Context, Match } from './model.ts';
import type { Page } from './types.ts';
import { sourcePath } from './config.ts';

function key(s?: string) {
  return (s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
}
function host(href: string) {
  try {
    const url = new URL(href);
    if (/^https?:$/.test(url.protocol))
      return url.hostname.replace(/^www\./, '').replace(/\.$/, '');
  } catch {}
  return '';
}
function consensus(pages: Map<string, Page>, read: (p: Page) => string) {
  const values = new Map<string, number>();
  let total = 0;
  for (const page of pages.values()) {
    const value = read(page);
    if (value) {
      values.set(value, (values.get(value) ?? 0) + 1);
      total++;
    }
  }
  for (const [value, count] of values) if (count > total / 2) return value;
  return '';
}
function fingerprint(build: Build) {
  const { pages } = build.scan;
  const home = pages.get('index.html');
  const titles = new Set<string>();
  const routes = new Set<string>();
  const bytes = new Set<string>();
  for (const [path, page] of pages) {
    if (path === '404.html' || path.endsWith('/404.html')) continue;
    if (path !== 'index.html') routes.add(path);
    for (const value of [page.title, page.heading]) {
      const title = key(value);
      if (
        title &&
        !/^(?:home|index|about|contact|pricing|welcome|blog|docs|documentation|login|sign in|home page|news|untitled|products|help|404|not found|services|shop|cart|dashboard|app|menu|support|faq)$/.test(
          title
        )
      )
        titles.add(title);
    }
  }
  for (const file of build.site.files.values()) {
    if (
      file.digest &&
      file.size > 32 &&
      /\.(?:html?|css|png|svg|jpe?g|webp|js|mjs|ico)$/i.test(file.path)
    )
      bytes.add(file.digest);
  }
  return {
    host: consensus(pages, (p) => host(p.canonical ?? '')),
    brand: consensus(pages, (p) => key(p.siteName)),
    home: (home?.title || home?.heading || '').slice(0, 140),
    titles,
    routes,
    bytes,
  };
}

function overlap(a: Set<string>, b: Set<string>) {
  let hits = 0;
  for (const key of a) if (b.has(key)) hits++;
  return hits;
}

// File names like index.html and favicon.ico alone say almost nothing about identity.
// Hold comparisons on explicit conflicts or large unexplained changes, never delete a build.
export function compareIdentity(ctx: Context): Match {
  const { next, old, config, visit } = ctx;
  const reasons: string[] = [],
    matches: string[] = [];
  const a = old ? fingerprint(old) : undefined,
    b = fingerprint(next);
  const intended = config.knownOrigin ? host(config.url) : '';
  const expected = a?.host || intended;
  if (b.host && expected && expected !== b.host) {
    reasons.push(
      'The new pages name ' +
        b.host +
        ' as their canonical site. The expected site is ' +
        expected +
        '.'
    );
  } else if (b.host && b.host === expected) matches.push('Canonical site · ' + b.host);
  if (intended && a?.host && intended !== a.host)
    reasons.push('The previous pages name ' + a.host + ' instead of ' + intended + '.');
  if (a) {
    const routes = overlap(a.routes, b.routes),
      titles = overlap(a.titles, b.titles),
      identical = overlap(a.bytes, b.bytes);
    if (a.brand && b.brand) {
      if (a.brand === b.brand) matches.push('Site name · ' + a.brand);
      else reasons.push('Site name changed from “' + a.brand + '” to “' + b.brand + '”.');
    }
    if (routes) matches.push(routes + ' shared page ' + (routes === 1 ? 'path' : 'paths'));
    if (titles)
      matches.push(
        titles + ' matching ' + (titles === 1 ? 'title or heading' : 'titles or headings')
      );
    if (identical) matches.push(identical + ' unchanged ' + (identical === 1 ? 'file' : 'files'));
    if (a.routes.size >= 4 && routes * 4 < a.routes.size) {
      reasons.push(
        'Only ' +
          routes +
          ' of ' +
          a.routes.size +
          ' previous page filenames remain. This could be a redesign or the wrong export.'
      );
    }
    if (!matches.length && !reasons.length) {
      if (a.home && b.home && a.home !== b.home)
        reasons.push(
          'Homepage changed from “' +
            a.home +
            '” to “' +
            b.home +
            '”. No distinctive page titles, paths or files matched.'
        );
      else
        reasons.push(
          'There is too little shared evidence to confirm these builds belong together. A shared index.html name alone is inconclusive.'
        );
    } else if (
      !titles &&
      a.home &&
      b.home &&
      a.home !== b.home &&
      !identical &&
      routes < 2 &&
      !b.host &&
      !b.brand
    ) {
      reasons.push(
        'Different homepage titles and no matching content. The only overlap is a common path.'
      );
    }
  }
  if (visit?.requests.length) {
    const paths = new Set([...next.site.files.keys()].map((p) => sourcePath(p, config)));
    const others = visit.requests.filter((r) => r.pathname !== new URL(config.url).pathname);
    const hits = others.filter((r) => paths.has(r.pathname)).length;
    if (others.length >= 3 && !hits && !matches.length)
      reasons.push(
        'None of the recorded paths beyond the homepage match the new files directly. Check the recording and the deployment folder.'
      );
  }
  return { matches, reasons, hold: reasons.length > 0 };
}
