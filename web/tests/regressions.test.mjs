import assert from 'node:assert/strict';
import test from 'node:test';
import { configFor } from '../src/config.ts';
import { review } from '../src/report.ts';
import { scan } from '../src/scan.ts';
import { parseVisit } from '../src/visit.ts';

const origin = 'https://fieldguide.example.test';
const prefix = '/guide/';
const address = origin + prefix;

const page = (title, content) =>
  '<html lang="en"><title>' + title + '</title><h1>' + title + '</h1>' + content;
const home = (content) => page('Ridgeline Field Guide', content);
const notFound = { '404.html': page('Page not found', '') };

function build(name, contents, config) {
  const files = new Map();
  for (const [path, value] of Object.entries(contents)) {
    const data = typeof value === 'string' ? { text: value } : value;
    files.set(path, { path, size: data.text?.length ?? 128, ...data });
  }
  const site = { name, files, notes: [] };
  return { site, scan: scan(site, config) };
}

function compare(before, after, mustWork = '') {
  const config = configFor(address, 'cloudflare');
  return {
    config,
    settings: { host: 'cloudflare', upload: 'standard', address, mustWork },
    task: 'compare',
    old: build('Previous build', { ...notFound, ...before }, config),
    next: build('Proposed build', { ...notFound, ...after }, config),
    demo: false,
  };
}

function capture(config, requests) {
  return parseVisit(
    JSON.stringify({
      log: {
        entries: requests.map(([pathname, type]) => ({
          _resourceType: type,
          request: { method: 'GET', url: origin + pathname },
          response: { status: 200 },
        })),
      },
    }),
    config
  );
}

test('a successful navigation cannot hide a script failure at the same address', () => {
  for (const first of ['document', 'script']) {
    const site = { 'index.html': home('') };
    const ctx = compare(site, site);
    const second = first === 'script' ? 'document' : 'script';
    ctx.visit = capture(ctx.config, [
      [prefix, first],
      ['/other/tracker.js', 'script'],
      [prefix, second],
      [prefix, second],
    ]);
    const { report } = review(ctx);
    assert.equal(report.replay.length, 2);
    const script = first === 'script' ? 1 : 2;
    assert.equal(report.scope.visit, 2);
    assert.equal(report.totals.broken, 1);
    assert.equal(report.timing.failing, script);
    assert.equal(report.findings[0].visitStep, script);
    assert.equal(report.findings[0].title, 'Script points to the wrong file type');
    assert.equal(report.replay[script - 1].order, script === 2 ? 3 : 1);
  }
});

test('the same path can be missing both as a bookmark and as an asset', () => {
  const ctx = compare(
    { 'index.html': home(''), 'rates.html': page('Rates', '') },
    { 'index.html': home('') }
  );
  ctx.visit = capture(ctx.config, [
    [prefix, 'document'],
    [prefix + 'rates', 'document'],
    [prefix + 'rates', 'script'],
  ]);
  const { report } = review(ctx);
  assert.equal(report.findings.length, 2);
  const saved = report.findings.find((f) => f.category === 'saved');
  assert.equal(saved.alsoInVisit, true);
  assert.equal(saved.visitStep, 2);
  assert.equal(report.findings.find((f) => f.category === 'visit').visitStep, 3);
});

test('carries bookmarks and old assets forward, then rechecks both repairs together', () => {
  const oldBundle = 'assets/runtime.1a2b3c4d.js';
  const newBundle = 'assets/runtime.2a3b4c5d.js';
  const originalPath = prefix + 'trail-notes';
  const replacementPath = prefix + 'route-manual';
  const section = page('Ridgeline trail notes', '<p id="gear">What to pack for the trail</p>');
  const ctx = compare(
    {
      'index.html': home(
        '<a href="trail-notes#gear">Equipment</a><script src="' + oldBundle + '"></script>'
      ),
      'trail-notes.html': section,
      [oldBundle]: { digest: 'original-bytes' },
    },
    {
      'index.html': home(
        '<a href="route-manual#gear">Equipment</a><script src="' + newBundle + '"></script>'
      ),
      'route-manual.html': section,
      [newBundle]: { digest: 'redesigned-bytes' },
      _redirects: '/guide/help /guide/route-manual 301\n',
    },
    originalPath + '#gear'
  );

  const { report: before } = review(ctx);
  const promisedSection = before.findings.find(
    (item) => item.category === 'saved' && item.path === originalPath + '#gear'
  );
  const oldAsset = before.findings.find(
    (item) => item.category === 'tab' && item.path === prefix + oldBundle
  );
  assert.equal(promisedSection?.status, 'broken');
  assert.deepEqual(promisedSection.redirect, { from: originalPath, to: replacementPath });
  assert.equal(oldAsset?.status, 'broken');
  assert.equal(oldAsset.retain?.file, oldBundle);

  const trial = { redirects: [promisedSection.redirect], keep: [oldAsset.retain.file] };
  const { report: after, resolver } = review(ctx, trial, before.totals);
  assert.equal(resolver.inspect(originalPath + '#gear').status, 'pass');
  assert.match(resolver.inspect(originalPath + '#gear').via, /_redirects:1/);
  assert.equal(resolver.inspect(prefix + 'help').target, 'route-manual.html');
  assert.equal(resolver.inspect(prefix + oldBundle).target, oldBundle);
  assert.ok(
    !after.findings.some(
      (item) => item.path === originalPath + '#gear' || item.path === prefix + oldBundle
    )
  );
  assert.equal(ctx.next.site.files.has(oldBundle), false);
  assert.equal(ctx.next.site.files.get('_redirects').text, '/guide/help /guide/route-manual 301\n');
});

test('distinguishes old failures from regressions and excludes old links that never worked', () => {
  const ctx = compare(
    {
      'index.html': home(
        '<a href="still-broken">Help</a><a href="lost-destination">Directions</a>' +
          '<a href="repaired-route">Map</a><a href="never-existed">Cabin</a>'
      ),
      'lost-destination.html': page('River access', ''),
    },
    {
      'index.html': home('\n\n<a href="still-broken">Help</a>\n<a href="repaired-route">Map</a>'),
      'repaired-route.html': page('Topographical map', ''),
    }
  );

  const { report } = review(ctx);
  const finding = (category, suffix) =>
    report.findings.find((item) => item.category === category && item.path === prefix + suffix);
  assert.deepEqual(
    [finding('build', 'still-broken')?.history, finding('build', 'still-broken')?.line],
    ['existing', 3]
  );
  assert.equal(finding('build', 'repaired-route')?.status, 'fixed');
  assert.equal(finding('saved', 'lost-destination')?.history, 'new');
  assert.equal(finding('saved', 'lost-destination')?.status, 'broken');
  assert.ok(!report.findings.some((item) => item.path === prefix + 'never-existed'));
});

test('rechecks the dependencies of an original stylesheet retained for an older tab', () => {
  const stylesheet = 'assets/theme.1a2b3c4d.css';
  const font = 'assets/field.1a2b3c4d.woff2';
  const ctx = compare(
    {
      'index.html': home('<link rel="stylesheet" href="' + stylesheet + '">'),
      [stylesheet]: {
        text: '@font-face { src: url("field.1a2b3c4d.woff2") }',
        digest: 'original-style',
      },
      [font]: { digest: 'original-font' },
    },
    {
      'index.html': home('<p>Fresh styles now ship with the page.</p>'),
    }
  );

  const styleOnly = { redirects: [], keep: [stylesheet] };
  const incomplete = review(ctx, styleOnly).report;
  assert.ok(
    incomplete.findings.some(
      (item) =>
        item.category === 'build' &&
        item.file === stylesheet &&
        item.path === prefix + font &&
        item.status === 'broken'
    )
  );
  const full = review(ctx, { redirects: [], keep: [stylesheet, font] }).report;
  assert.ok(!full.findings.some((item) => item.status === 'broken'));
});

test('marks an unchanged inline SVG symbol as working in comparison mode', () => {
  const svg = '<svg><symbol id="marker"></symbol><use href="#marker"></use></svg>';
  const ctx = compare({ 'index.html': home(svg) }, { 'index.html': home(svg) });
  const { report } = review(ctx);
  assert.equal(report.totals.broken, 0, JSON.stringify(report.findings));
  assert.ok(!report.findings.some((item) => item.path.endsWith('#marker')));
});

test('reports a versioned script redirected to HTML as broken in both tab and recorded-visit results', () => {
  const asset = 'assets/index.1a2b3c4d.js';
  const ctx = compare(
    {
      'index.html': home('<script src="' + asset + '"></script>'),
      [asset]: { digest: 'old-script' },
    },
    {
      'index.html': home('<p>Fallback introduction</p>'),
      'welcome.html': { text: page('Welcome to Ridgeline', ''), digest: 'new-page' },
      _redirects: '/guide/' + asset + ' /guide/welcome 301\n',
    }
  );
  ctx.visit = capture(ctx.config, [
    [prefix, 'document'],
    [prefix + asset, 'script'],
  ]);

  const { report } = review(ctx);
  assert.deepEqual(
    report.replay.map(({ order, status }) => [order, status]),
    [
      [1, 'pass'],
      [2, 'broken'],
    ]
  );
  for (const category of ['tab', 'visit']) {
    const failure = report.findings.find(
      (item) => item.category === category && item.path === prefix + asset
    );
    assert.equal(failure?.status, 'broken', JSON.stringify(failure));
    assert.match(failure.title, /wrong file type/);
    assert.equal(failure.retain, undefined);
  }
});

test('does not recommend a redirect when a clean URL serves a different file than the matching page', () => {
  const hikers = page(
    'North Ridge emergency instructions',
    '<p>Call for help at the marked stations.</p>'
  );
  const ctx = compare(
    {
      'index.html': home('<a href="help-for-hikers">Help</a>'),
      'help-for-hikers.html': { text: hikers, digest: 'same-displaced-page' },
    },
    {
      'index.html': home('<p>Ridge navigation</p>'),
      'safety.html': { text: hikers, digest: 'same-displaced-page' },
      'safety/index.html': page('Trail closures', '<p>Routes closed during high winds.</p>'),
    }
  );
  const { report, resolver } = review(ctx);
  assert.equal(resolver.inspect(prefix + 'safety').target, 'safety/index.html');
  const displaced = report.findings.find(
    (item) => item.category === 'saved' && item.path === prefix + 'help-for-hikers'
  );
  assert.equal(displaced?.status, 'broken');
  assert.notEqual(displaced.redirect?.to, prefix + 'safety', JSON.stringify(displaced));
});

test('keeps the deployment prefix in replay and flags URLs belonging to a neighboring path', () => {
  const config = configFor(origin + '/fold/%C3%A9tude/', 'cloudflare');
  const next = build(
    'Proposed build',
    {
      'index.html': home('<a href="chapter/#map">Visit</a><img src="/fold/%C3%A9tudes/map.svg">'),
      'chapter/index.html': page('Ridgeline maps', '<p id="map">Topography</p>'),
      'map.svg': { digest: 'same-map' },
    },
    config
  );
  const ctx = {
    config,
    settings: {
      host: 'cloudflare',
      upload: 'standard',
      address: config.url,
      mustWork: '/fold/%C3%A9tude/chapter/#map',
    },
    task: 'check',
    next,
    demo: false,
  };
  const { report, resolver } = review(ctx);
  assert.equal(report.watches[0].status, 'pass');
  assert.equal(resolver.inspect('/fold/%C3%A9tude/chapter/#map').target, 'chapter/index.html');
  const outside = report.findings.find((item) => item.path === '/fold/%C3%A9tudes/map.svg');
  assert.equal(outside?.status, 'broken');
  assert.equal(outside.title, 'Outside deployment path');
});

test('a successful captured script with different deployed bytes gets a cache-compatibility review', () => {
  const url = prefix + 'app.js';
  const ctx = compare(
    {
      'index.html': home('<script src="app.js"></script>'),
      'app.js': { digest: 'old-script' },
    },
    {
      'index.html': home('<script src="app.js"></script>'),
      'app.js': { digest: 'new-script' },
    }
  );
  ctx.visit = capture(ctx.config, [
    [prefix, 'document'],
    [url + '?ver=1', 'script'],
  ]);

  const { report } = review(ctx);
  assert.equal(report.replay[1].path, url);
  assert.equal(report.replay[1].status, 'review');
  assert.equal(report.replay[1].reason, 'Asset changed at the same URL');
  assert.ok(
    report.findings.some(
      (item) => item.path === url && item.category === 'visit' && item.status === 'review'
    )
  );
  assert.ok(
    report.findings.some(
      (item) => item.path === url && item.category === 'tab' && item.status === 'review'
    )
  );
  assert.equal(report.totals.broken, 0);
});

test('recognizes an extensionless stylesheet reference that is redirected to HTML', () => {
  const ctx = compare(
    {
      'index.html': home('<link rel="stylesheet" href="theme">'),
      'theme.css': 'body { color: black }',
      _redirects: '/guide/theme /guide/theme.css 200\n',
    },
    {
      'index.html': home('<link rel="stylesheet" href="theme">'),
      'welcome.html': page('Ridgeline welcome', ''),
      _redirects: '/guide/theme /guide/welcome 301\n',
    }
  );

  const { report } = review(ctx);
  const stylesheet = report.findings.find(
    (item) => item.category === 'build' && item.path === prefix + 'theme'
  );
  assert.equal(stylesheet?.status, 'broken', JSON.stringify(report.findings));
  assert.match(stylesheet.title, /wrong file type/);
});

test('withholds a case correction when a Pages rule makes that replacement fail', () => {
  const ctx = compare(
    {
      'index.html': home('<p>Use the latest trail map.</p>'),
    },
    {
      'index.html': home('<a href="PLAN.html">Trail map</a>'),
      'plan.html': page('Trail route plan', ''),
      _redirects: '/guide/plan.html /guide/missing-map 301\n',
    }
  );

  const { report, resolver } = review(ctx);
  const failure = report.findings.find(
    (item) => item.category === 'build' && item.path === prefix + 'PLAN.html'
  );
  assert.equal(ctx.next.scan.refs[0].fix, prefix + 'plan.html');
  assert.equal(resolver.inspect(prefix + 'plan.html').status, 'broken');
  assert.equal(failure?.title, 'Filename case');
  assert.doesNotMatch(failure.advice, /\/guide\/plan\.html/);
});
