import test from 'node:test';
import assert from 'node:assert/strict';
import { configFor, defaults, parseWatchList } from '../src/config.ts';
import { review } from '../src/report.ts';
import { analyze } from '../src/analyze.ts';
import { samplePaths, example, zipFile, sampleBuild } from '../src/example.ts';
import { readSelected, zipFiles, readZip } from '../src/files.ts';
import { livePage, publicURL, readPage } from '../src/input.ts';
import { isVersioned, patchZip, proposedBuild } from '../src/trial.ts';

const seat = samplePaths[3].slice(1);
const fix = { keep: [seat], redirects: [{ from: '/tickets/', to: '/fares/' }] };
const decoder = new TextDecoder();

test('demo goes through both ZIP readers and catches a post-deploy navigation break as well as the lazy module', async () => {
  const { ctx, files } = await example();
  const { report } = review(ctx);
  assert.equal(report.identity.hold, false);
  assert.deepEqual(
    report.findings.map((f) => [f.category, f.path]),
    [
      ['visit', samplePaths[3]],
      ['saved', '/tickets/'],
    ]
  );
  assert.deepEqual(report.findings[1].redirect, fix.redirects[0]);
  assert.equal(report.findings[0].retain.file, seat);
  assert.equal(
    review({ ...ctx, old: undefined, task: 'check', visit: undefined }).report.totals.broken,
    0
  );
  assert.equal(review(ctx, { keep: [seat], redirects: [] }).report.totals.broken, 1);
  const plan = review(ctx, fix, report.totals);
  assert.equal(plan.report.totals.broken, 0);
  assert.equal(plan.report.totals.review, 0);
  assert.equal(plan.report.replay[3].preserved, true);
  assert.equal(plan.resolver.inspect('/tickets/').target, 'fares/index.html');
  assert.equal(plan.report.plan.previous.broken, 2);
  const archive = await patchZip(ctx, fix, files);
  const filesOut = await readSelected(
    [zipFile(archive, 'pathlift-patch.zip')],
    new Set([seat, '_redirects'])
  );
  assert.equal(decoder.decode(filesOut.get('_redirects')), '/tickets/ /fares/ 301\n');
  assert.deepEqual(filesOut.get(seat), sampleBuild(true).get(seat));
  assert.deepEqual([...ctx.next.site.files.keys()].sort(), [...sampleBuild(false).keys()].sort());
  assert.equal(review(ctx).report.totals.broken, 2);
});
test('export can be overlaid onto the candidate and rechecked from scratch', async () => {
  const { ctx, files } = await example();
  const candidate = sampleBuild(false);
  const original = '# Destination from the old guide\r\n/old-island /book/ 302\r\n';
  const bytes = new TextEncoder().encode(original);
  candidate.set('_redirects', bytes);
  ctx.next.site.files.set('_redirects', { path: '_redirects', size: bytes.length, text: original });
  const patch = zipFile(await patchZip(ctx, fix, files), 'patch.zip');
  const changed = await readSelected([patch], new Set([seat, '_redirects']));
  assert.equal(decoder.decode(changed.get('_redirects')), '/tickets/ /fares/ 301\n' + original);
  const site = await readZip(
    zipFile(await zipFiles(new Map([...candidate, ...changed])), 'patched.zip')
  );
  const check = review({ ...ctx, next: { site, scan: analyze(site, ctx.config) } });
  assert.equal(check.report.totals.broken, 0);
  assert.equal(check.resolver.inspect('/old-island').target, 'book/index.html');
});
test('patch export stops if the original file has changed', async () => {
  const { ctx } = await example();
  const old = sampleBuild(true);
  old.set(seat, new TextEncoder().encode('new bytes'));
  const files = [zipFile(await zipFiles(old), 'changed.zip')];
  await assert.rejects(() => patchZip(ctx, fix, files), /changed/);
});
test('rejects loops, hosts, wildcards, overrides, overwrites, duplicate paths and missing destinations', async () => {
  const { ctx } = await example();
  const input = (from, to) => ({ keep: [], redirects: [{ from, to }] });
  for (const path of [
    '/missing',
    '/tickets/',
    '/assets/site.css',
    'https://elsewhere.test',
    '//host',
    '/a#b',
    '/a*',
    '/p\n/',
    '/x%0Ah',
    '/a?x=2',
    '/x:code',
  ])
    assert.throws(() => proposedBuild(ctx, input('/tickets/', path)));
  for (const name of [
    'index.html',
    '_redirects',
    'missing.js',
    '../private',
    'assets/site.css',
    '_worker.js',
  ])
    assert.throws(() => proposedBuild(ctx, { keep: [name], redirects: [] }));
  assert.throws(() => proposedBuild(ctx, { keep: [seat, seat], redirects: [] }));
  assert.throws(() =>
    proposedBuild(ctx, { keep: [], redirects: [...fix.redirects, ...fix.redirects] })
  );
  assert.throws(() => proposedBuild({ ...ctx, config: configFor('', 'static') }, fix));
  assert.equal(isVersioned('app.1f99bd45.js'), true);
  assert.equal(isVersioned('latest.js'), false);
});
function compare(a, b, config = configFor('', 'cloudflare')) {
  function build(obj) {
    const site = {
      files: new Map(
        Object.entries(obj).map(([path, text]) => [path, { path, text, size: text.length }])
      ),
      name: 'output',
      notes: [],
    };
    return { site, scan: analyze(site, config) };
  }
  return {
    config,
    next: build(b),
    old: build(a),
    task: 'compare',
    settings: defaults,
    demo: false,
  };
}
test('index file or favicon alone does not identify a site', () => {
  const ctx = compare(
    { 'index.html': '<title>Dental practice</title>', 'favicon.ico': 'a' },
    { 'index.html': '<title>Book your crossing</title>', 'favicon.ico': 'b' }
  );
  const r = review(ctx).report;
  assert.equal(r.identity.hold, true);
  assert.match(r.identity.reasons.join(' '), /Dental practice/);
});
test('canonical conflicts and missing most known pages require confirmation even on a redesign', () => {
  const a = { 'index.html': '<link rel="canonical" href="https://www.alder.example">' };
  for (let n = 0; n < 6; n++) a[n + '.html'] = '<title>Room ' + n + '</title>';
  const r = review(
    compare(a, { 'index.html': '<link rel="canonical" href="https://wrong.example">' })
  ).report;
  assert.equal(r.identity.reasons.length, 2);
  const same = review(
    compare(a, { ...a, 'index.html': '<link rel="canonical" href="https://alder.example/">' })
  ).report;
  assert.equal(same.identity.hold, false);
});
test('reports removed target id after an apparently successful redirect', () => {
  const old = {
    'index.html': '<a href="/read#entry">Open</a>',
    'read.html': '<h1 id=entry>Open</h1>',
  };
  const current = {
    'index.html': '<a href="/new">Open</a>',
    'new.html': '<h1 id=moved>Open</h1>',
    _redirects: '/read /new 301',
  };
  const result = review(compare(old, current));
  assert.equal(result.report.findings.length, 1);
  assert.equal(result.report.findings[0].path, '/read#entry');
  assert.equal(result.report.findings[0].after, 'new.html');
  assert.equal(result.resolver.inspect('/read').status, 'pass');
});
test('separates broken links that existed and those actually fixed', () => {
  const previous = { 'index.html': '<a href="/stay.pdf">File</a><img src="ok.png">' };
  const ctx = compare(previous, { ...previous, 'ok.png': 'foo' });
  const report = review(ctx).report;
  assert.deepEqual(
    report.findings.map((f) => [f.history, f.status]),
    [
      ['existing', 'broken'],
      ['recovered', 'fixed'],
    ]
  );
});
test('strict deployment and watch paths', () => {
  for (const address of [
    'http://user@test.site',
    '/route//here',
    'https:///test',
    'file:/Users/a',
    'host:a',
    'data:text/html,no',
    '/foo/%2e.',
    'https://test.site/abc?y',
    '//other.test',
    'x/%xx',
  ])
    assert.throws(() => configFor(address, 'pages'), address);
  const cfg = configFor('alder.example/guide', 'cloudflare');
  assert.equal(cfg.url, 'https://alder.example/guide/');
  assert.equal(parseWatchList('/help#id\nhttps://alder.example/help#id', cfg).length, 1);
  for (const path of [
    'https://wrong.example/',
    '//other',
    '/bad?token=secret',
    '/../private',
    'javascript:alert()',
    '/bad%ZZ',
  ])
    assert.throws(() => parseWatchList(path, cfg));
});
test('the live check is one explicit public HTTPS page without cookies, following links or redirects', async () => {
  const cfg = configFor('https://weather.example/forecast', 'cloudflare');
  let calls = 0;
  const site = await livePage(cfg, async (url, opts) => {
    assert.equal(url, cfg.url);
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.referrerPolicy, 'no-referrer');
    calls++;
    return new Response('<title>Weather</title><img src="/map.png">', {
      headers: { 'Content-Type': 'text/html; charset=UTF-8' },
    });
  });
  assert.equal(calls, 1);
  assert.equal(site.files.size, 1);
  assert.equal(analyze(site, cfg).refs[0].pathname, '/map.png');
  for (const url of [
    'http://alder.example',
    'http://localhost',
    'https://169.254.1.1',
    'https://[::1]',
    'https://127.1',
    '/',
    'https://a.local',
    'https://example.org:8000/',
  ])
    assert.throws(() => publicURL(configFor(url, 'static')));
  await assert.rejects(
    () => livePage(cfg, () => Promise.reject(new TypeError('Failed to fetch'))),
    /cross-origin/
  );
  await assert.rejects(() => livePage(cfg, async () => new Response('not HTML')), /HTML/);
  await assert.rejects(
    () =>
      livePage(
        cfg,
        async () =>
          new Response('x', { headers: { 'Content-Type': 'text/html', 'Content-length': 4194305 } })
      ),
    /4 MiB/
  );
  await assert.rejects(() => readPage(new File(['{"not":"html"}'], 'old.html')), /HTML/);
});
