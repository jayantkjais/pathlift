import assert from 'node:assert/strict';
import test from 'node:test';
import { configFor } from '../src/config.ts';
import { moduleEdges } from '../src/modules.ts';
import { review } from '../src/report.ts';
import { scan } from '../src/scan.ts';

const address = 'https://fieldguide.example.test/guide/';
const config = configFor(address, 'static');

function buildInput(contents, cfg) {
  const files = new Map();
  for (const [path, item] of Object.entries(contents)) {
    const values = typeof item === 'string' ? { text: item } : item;
    files.set(path, { path, size: values.text?.length ?? 0, ...values });
  }
  const site = { name: 'Field guide', files, notes: [] };
  return { site, scan: scan(site, cfg) };
}

function analyze(contents, cfg = config) {
  const build = buildInput(contents, cfg);
  return moduleEdges(build.site, build.scan, cfg);
}

function connections(result) {
  return result.refs.map(({ source, line, attr, pathname, target }) => [
    source,
    line,
    attr,
    pathname,
    target,
  ]);
}

test('walks reachable external modules and reports literal lazy imports with accurate file locations', () => {
  const result = analyze({
    'index.html': '<script type="module" src="assets/start.js?v=1"></script>',
    'assets/start.js': [
      '// import "./fake.js";',
      'import "./bundle.mjs";',
      'export { map } from "./shared.mjs";',
      'export * from "./reexport.mjs";',
      'const fake = /import\\(".\\/regex\\.js"\\)/u;',
      'const template = `anything import("./fake2.js")`;',
      'const route = () => import(`./lazy-\\u00E9.mjs`);',
      'const asset = new URL("../map.svg#outline", import.meta.url);',
    ].join('\n'),
    'assets/bundle.mjs': 'import "./start.js";',
    'assets/shared.mjs': 'export const map = null;',
    'assets/reexport.mjs': 'import "./bundle.mjs";',
    'map.svg': {},
    'unrelated.js': 'import "./wrong.js";',
  });
  assert.deepEqual(connections(result), [
    ['assets/start.js', 2, 'import', '/guide/assets/bundle.mjs', 'assets/bundle.mjs'],
    ['assets/start.js', 3, 'export from', '/guide/assets/shared.mjs', 'assets/shared.mjs'],
    ['assets/start.js', 4, 'export from', '/guide/assets/reexport.mjs', 'assets/reexport.mjs'],
    ['assets/start.js', 7, 'import()', '/guide/assets/lazy-%C3%A9.mjs', undefined],
    ['assets/start.js', 8, 'new URL()', '/guide/map.svg', 'map.svg'],
    ['assets/bundle.mjs', 1, 'import', '/guide/assets/start.js', 'assets/start.js'],
    ['assets/reexport.mjs', 1, 'import', '/guide/assets/bundle.mjs', 'assets/bundle.mjs'],
  ]);
  assert.equal(result.refs[3].reason, 'File not found');
  assert.equal(result.refs[4].hash, 'outline');
  assert.match(result.notes[0], /static candidates/);
});

test('uses HTML base and physical script line numbers for inline modules on a non-home page', () => {
  const result = analyze({
    'index.html': '<a href="/guide/routes/">Field guide</a>',
    'routes/index.html':
      '<html>\r\n<base href="../app/">\r\n<template><script type=module>import "./template.js"</script></template>\r\n' +
      '<script type=module\r\n defer>\r\nimport "./entry.js";\r\nnew URL("map.svg", import.meta["url"]);\r\n</script>\r\n' +
      '<script src="entry.js" type="module">import "./ignored.js";</script>\r\n' +
      '<script type="application/json">{"unrelated":"import"}</script>',
    'app/entry.js': 'const available = true;',
    'app/map.svg': {},
  });
  assert.deepEqual(connections(result), [
    ['routes/index.html', 6, 'import', '/guide/app/entry.js', 'app/entry.js'],
    ['routes/index.html', 7, 'new URL()', '/guide/app/map.svg', 'app/map.svg'],
  ]);
});

test('handles dynamic imports in classic scripts through a redirect or rewrite', () => {
  const result = analyze(
    {
      'index.html': '<script src="old/app.js"></script><script src="alias/app.js"></script>',
      _redirects:
        '/guide/old/app.js /guide/new/run.js 301\n/guide/alias/app.js /guide/new/run.js 200\n',
      'new/run.js': 'window.addEventListener("hashchange", () => import("./lazy.mjs"));',
      'new/lazy.mjs': 'export const done = true;',
      'alias/lazy.mjs': 'import "./part.js";',
      'alias/part.js': '',
    },
    configFor(address, 'cloudflare')
  );
  assert.deepEqual(connections(result), [
    ['new/run.js', 1, 'import()', '/guide/new/lazy.mjs', 'new/lazy.mjs'],
    ['new/run.js', 1, 'import()', '/guide/alias/lazy.mjs', 'alias/lazy.mjs'],
    ['alias/lazy.mjs', 1, 'import', '/guide/alias/part.js', 'alias/part.js'],
  ]);
});

test('skips mapping and computed expressions with explicit coverage, never scans strings or comments as code', () => {
  const result = analyze({
    'index.html':
      '<script type=importmap>{"imports":{"./logical.mjs":"./actual.mjs"}}</script>' +
      '<script type=module>import "./logical.mjs"; new URL("x.svg", import.meta.url);</script>' +
      '<script type=module src="entry.js"></script>',
    'entry.js': 'import "./could-be-mapped.mjs"; import(variable + ".mjs");',
    'unmapped.html':
      '<script type=module>import "framework"; import("https://remote.test/file.js");</script>',
    'x.svg': {},
  });
  assert.deepEqual(connections(result), [['index.html', 1, 'new URL()', '/guide/x.svg', 'x.svg']]);
  assert.equal(result.skipped, 6);
  assert.match(result.notes.join('\n'), /import map/i);
  assert.match(result.notes.join('\n'), /Computed imports/);
  assert.match(result.notes.join('\n'), /Bare module specifiers/);
});

test('skips probable shadowed URL constructors and preserves other imports', () => {
  const result = analyze({
    'index.html': '<script type=module src="entry.js"></script>',
    'entry.js':
      'const { custom: URL } = helpers; new URL("asset.svg", import.meta.url); import "./live.js";',
    'live.js': '',
  });
  assert.deepEqual(connections(result), [['entry.js', 1, 'import', '/guide/live.js', 'live.js']]);
  assert.match(result.notes[0], /uncertain module asset URLs/);
});

test('reports unsafe paths and excludes nonlocal origins without fetching them', () => {
  const result = analyze({
    'index.html': '<script type=module src="app.js"></script>',
    'app.js': [
      'import "/other/assets/logo.mjs";',
      'import "./bad%zz.mjs";',
      'import "./%2e%2e/outside.mjs";',
      'import "./x%2Fy.mjs";',
      'import "https://fieldguide.example.test:443/guide/linked.mjs";',
      'import "https://fieldguide.example.test:444/guide/remote.mjs";',
      'import "data:text/javascript,export%20{}";',
    ].join('\n'),
    'linked.mjs': '',
  });
  assert.deepEqual(
    result.refs.map(({ pathname, reason }) => [pathname, reason]),
    [
      ['/other/assets/logo.mjs', 'Outside deployment path'],
      ['', 'Invalid URL'],
      ['', 'Unsupported path'],
      ['', 'Unsupported path'],
      ['/guide/linked.mjs', undefined],
    ]
  );
  assert.equal(result.skipped, 2);
});

test('separates JSON and CSS import attributes from JavaScript transitive parsing', () => {
  const result = analyze({
    'index.html': '<script type=module src="entry.js"></script>',
    'entry.js':
      'import data from "./data.json" with { type: "json" }; import "./styles.css" with { type: "css" };',
    'data.json': {},
    'styles.css': 'body { color: black }',
  });
  assert.equal(result.notes.length, 0);
  assert.deepEqual(
    result.refs.map(({ target, reason }) => [target, reason]),
    [
      ['data.json', undefined],
      ['styles.css', undefined],
    ]
  );
});

test('keeps inspecting valid scripts when another has invalid syntax, unavailable text, or excessive nesting', () => {
  const result = analyze({
    'index.html':
      '<script type=module src="syntax.js"></script><script type=module src="no-content.js"></script>' +
      '<script type=module src="nest.mjs"></script><script type=module src="oversize.mjs"></script>' +
      '<script type=module>import "./fine.mjs";</script>',
    'syntax.js': 'export {};\nconst bad = @;',
    'no-content.js': { readError: 'Source unavailable.' },
    'nest.mjs': '('.repeat(8000) + 'true' + ')'.repeat(8000),
    'oversize.mjs': ' '.repeat(1024 * 1024 + 1),
    'fine.mjs': '',
  });
  assert.deepEqual(
    result.refs.map(({ target }) => target),
    ['fine.mjs']
  );
  assert.equal(result.skipped, 4);
  assert.match(result.notes.join('\n'), /invalid syntax\. First occurrence syntax\.js:2/);
  assert.match(result.notes.join('\n'), /could not be read/);
  assert.match(result.notes.join('\n'), /nesting limit/);
  assert.match(result.notes.join('\n'), /inspection limit/);
});

test('surfaces the deleted lazy module as a stale-tab regression without a browser recording', () => {
  const lazy = 'assets/panel.1a2b3c4d.mjs';
  const cfg = configFor(address, 'cloudflare');
  function analyzed(contents) {
    const build = buildInput(contents, cfg);
    const edges = moduleEdges(build.site, build.scan, cfg);
    return {
      site: build.site,
      scan: {
        pages: build.scan.pages,
        refs: [...build.scan.refs, ...edges.refs],
        notes: [...build.scan.notes, ...edges.notes],
        skipped: build.scan.skipped + edges.skipped,
      },
    };
  }
  const old = analyzed({
    'index.html': '<script type=module src="assets/main.js"></script>',
    'assets/main.js': 'export function openPanel() { return import("./panel.1a2b3c4d.mjs"); }',
    [lazy]: { text: 'export const ready = true;', size: 64, digest: 'original-panel-bytes' },
    '404.html': '<h1>Not found</h1>',
  });
  const next = analyzed({
    'index.html': '<script type=module src="assets/main.js"></script>',
    'assets/main.js': 'export function openPanel() { return import("./panel.2b3c4d5e.mjs"); }',
    'assets/panel.2b3c4d5e.mjs': 'export const ready = true;',
    '404.html': '<h1>Not found</h1>',
  });
  const { report } = review({
    config: cfg,
    settings: { host: 'cloudflare', upload: 'standard', address, mustWork: '' },
    task: 'compare',
    demo: false,
    old,
    next,
  });
  const issue = report.findings.find(
    (finding) => finding.category === 'tab' && finding.path === '/guide/' + lazy
  );
  assert.equal(issue?.status, 'broken', JSON.stringify(report.findings));
  assert.equal(issue.file, 'assets/main.js');
  assert.deepEqual(issue.retain, { file: lazy, size: 64 });
});
