import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { example, samplePaths } from '../src/example.ts';
import { analyze } from '../src/analyze.ts';
import { review } from '../src/report.ts';
import { defaults, configFor } from '../src/config.ts';
import { pairTotals, atRollback } from '../src/rollback.ts';

const replacement = '/assets/seats.91edb672.js';
const asBytes = (path, text) => ({
  path,
  text,
  size: Buffer.byteLength(text),
  digest: createHash('sha256').update(text).digest('hex'),
});

function build(config, source) {
  const files = new Map(
    Object.entries({ '404.html': '<h1>Not found</h1>', ...source }).map(([path, text]) => [
      path,
      asBytes(path, text),
    ])
  );
  const site = { files, name: 'shop', notes: [] };
  return { site, scan: analyze(site, config) };
}

function compare(a, b, visit) {
  const settings = { ...defaults, address: 'https://workshop.example/' };
  const config = configFor(settings.address, settings.host);
  return review({
    settings,
    config,
    demo: false,
    task: 'compare',
    old: build(config, a),
    next: build(config, b),
    visit: visit && {
      requests: visit.map(([pathname, type], i) => ({ pathname, type, order: i + 1 })),
      notes: [],
      skipped: 0,
      origin: 'https://workshop.example',
    },
  }).report;
}

test('a forward repair does not protect the new page after rollback', async () => {
  const { ctx } = await example();
  const before = review(ctx).report;
  const repaired = review(ctx, {
    keep: [samplePaths[3].slice(1)],
    redirects: [{ from: '/tickets/', to: '/fares/' }],
  }).report;
  assert.equal(repaired.totals.broken, 0);
  assert.equal(repaired.timing.clear, 6);
  for (const { rollback: r } of [before, repaired]) {
    assert.equal(r.broken, 1);
    assert.equal(r.review, 0);
    assert.equal(r.checked, 2);
    assert.equal(r.findings[0].path, replacement);
    assert.equal(r.findings[0].source, 'book/index.html');
    assert.equal(r.findings[0].line, 7);
    assert.equal(r.findings[0].reason, 'File not found');
    const range = r.findings[0].window;
    assert.deepEqual(range, { latestDeploy: 2, sourceStep: 3, requestStep: 4 });
    assert.equal(r.timing.pairs, 15);
    assert.equal(r.timing.exposed, 3);
    assert.equal(r.timing.uncertain, 0);
    const intervals = [];
    for (let d = 0; d < 5; d++)
      for (let restore = d + 1; restore <= 5; restore++)
        if (atRollback(range, d, restore)) intervals.push([d, restore]);
    assert.deepEqual(intervals, [
      [0, 3],
      [1, 3],
      [2, 3],
    ]);
  }
});

test('the previous host can already serve the future file, directly or by its own rule', async () => {
  const { ctx } = await example();
  const candidate = ctx.next.site.files.get(replacement.slice(1));
  const alias = 'frozen/script.1111aaaa.js';
  ctx.old.site.files.set(alias, { ...candidate, path: alias });
  ctx.old.site.files.set(
    '_redirects',
    asBytes('_redirects', replacement + ' /' + alias + ' 200\n')
  );
  ctx.old.scan = analyze(ctx.old.site, ctx.config);
  const { rollback } = review(ctx).report;
  assert.equal(rollback.broken, 0);
  assert.equal(rollback.review, 0);
  assert.equal(rollback.timing.exposed, 0);
  ctx.old.site.files.set(alias, asBytes(alias, 'export const incompatible = true'));
  const changed = review(ctx).report.rollback;
  assert.equal(changed.broken, 0);
  assert.equal(changed.review, 1);
  assert.equal(changed.timing.uncertain, 3);
});

test('only a complete pair of builds supports a rollback comparison', async () => {
  const { ctx } = await example();
  for (const task of ['live', 'page', 'check'])
    assert.equal(review({ ...ctx, task }).report.rollback, undefined);
  const r = review({ ...ctx, visit: undefined }).report.rollback;
  assert.equal(r.broken, 1);
  assert.equal(r.findings[0].window, undefined);
  assert.equal(r.timing, undefined);
});

test('skips links and present failures, counts a missing shared asset just once', () => {
  const repeated = '<img src="/before.png"><img src="/before.png">';
  const r = compare(
    { 'index.html': 'Old' },
    {
      'index.html': '<a href="/added">Next</a>' + repeated + '<img src="/broken-both.png">',
      'added.html': repeated,
      'before.png': 'image',
    }
  ).rollback;
  assert.equal(r.checked, 1);
  assert.equal(r.broken, 1);
  assert.equal(r.findings[0].path, '/before.png');
  assert.equal(r.findings[0].sources, 2);
  assert.equal(r.timing, undefined);
});

test('a replaced parent limits when a nested new reference could have loaded', () => {
  const file = (entry) => '<script type="module" src="/' + entry + '.js"></script>';
  const r = compare(
    {
      'index.html': file('old'),
      'old.js': 'import("./red.js")',
      'red.js': 'void 0',
    },
    {
      'index.html': file('new'),
      'new.js': 'import("./blue.js")',
      'blue.js': 'void 0',
    },
    [
      ['/', 'document'],
      ['/old.js', 'script'],
      ['/red.js', 'script'],
    ]
  ).rollback;
  assert.equal(r.checked, 2);
  assert.equal(r.broken, 2);
  assert.equal(r.timing.exposed, 2);
  assert.deepEqual(r.findings.find((i) => i.path === '/blue.js').window, {
    latestDeploy: 0,
    sourceStep: 2,
    requestStep: 3,
  });
  assert.equal(atRollback(r.findings.find((i) => i.path === '/blue.js').window, 1, 2), false);
});

test('ambiguous replacement imports have static evidence but no invented timing', () => {
  const doc = (a) =>
    '<script type="module">' + a.map((n) => 'import("./' + n + '.js")').join(';') + '</script>';
  const r = compare(
    {
      'index.html': doc(['old']),
      'old.js': 'void 0',
    },
    {
      'index.html': doc(['y', 'z']),
      'y.js': 'void 0',
      'z.js': 'void 0',
    },
    [
      ['/', 'document'],
      ['/old.js', 'script'],
    ]
  ).rollback;
  assert.equal(r.broken, 2);
  assert.ok(r.findings.every((f) => !f.window));
  assert.equal(r.timing, undefined);
});

test('overlapping deployment and rollback windows agree with exhaustive enumeration', () => {
  for (let n = 2; n <= 45; n++) {
    const events = [];
    for (let i = 1; i < n; i++) {
      const sourceStep = 1 + ((n * 37 + i * 17 + 1) % i);
      const latestDeploy = (n * 11 + 3 * i) % sourceStep;
      events.push({
        status: i % 3 ? 'broken' : 'review',
        window: { latestDeploy, sourceStep, requestStep: i + 1 },
      });
    }
    const actual = pairTotals(n, events);
    let exposed = 0,
      uncertain = 0;
    for (let d = 0; d < n; d++)
      for (let r = d + 1; r <= n; r++) {
        const affected = events.filter(
          ({ window: w }) => d <= w.latestDeploy && w.sourceStep <= r && r < w.requestStep
        );
        if (affected.some((x) => x.status === 'broken')) exposed++;
        else if (affected.length) uncertain++;
      }
    assert.equal(actual.pairs, (n * (n + 1)) / 2);
    assert.equal(actual.exposed, exposed);
    assert.equal(actual.uncertain, uncertain);
  }
});

test('a long visit has compact timing evidence and no count overflow', () => {
  const n = 2000;
  const events = Array.from({ length: n - 1 }, (_, i) => ({
    status: 'broken',
    window: { latestDeploy: i, sourceStep: i + 1, requestStep: n },
  }));
  const actual = pairTotals(n, events);
  assert.equal(actual.pairs, 2001000);
  assert.equal(actual.exposed, 1999000);
  assert.ok(JSON.stringify(actual).length < 512);
});
