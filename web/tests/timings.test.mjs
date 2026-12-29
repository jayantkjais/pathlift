import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { affectedSteps, afterDeploy, exposure, sweep } from '../src/boundary.ts';
import { review } from '../src/report.ts';
import { example, samplePaths } from '../src/example.ts';
import { analyze } from '../src/analyze.ts';
import { isVersioned } from '../src/trial.ts';

function replace(build, path, text, config) {
  build.site.files.set(path, {
    path,
    size: Buffer.byteLength(text),
    text,
    digest: createHash('sha256').update(text).digest('hex'),
  });
  build.scan = analyze(build.site, config);
}
test('groups adjacent release positions and rechecks every one after a trial', async () => {
  const { ctx } = await example();
  const before = sweep(review(ctx).report.replay);
  assert.deepEqual(before, {
    total: 6,
    failing: 1,
    needsReview: 0,
    clear: 5,
    worst: 3,
    ranges: [
      { from: 0, through: 2, broken: 0, review: 0 },
      { from: 3, through: 3, broken: 1, review: 0 },
      { from: 4, through: 5, broken: 0, review: 0 },
    ],
  });
  const after = sweep(
    review(ctx, { keep: [samplePaths[3].slice(1)], redirects: [] }).report.replay
  );
  assert.deepEqual(after.ranges, [{ from: 0, through: 5, broken: 0, review: 0 }]);
  assert.equal(after.clear, 6);
});
test('tracks a replaced entry module through to its lazy import without guessing by filename', async () => {
  const { ctx } = await example();
  const oldEntry = 'assets/entry.7a522c86.js',
    newEntry = 'assets/entry.31cd70f0.js';
  for (const [build, entry, child] of [
    [ctx.old, oldEntry, 'seats.39a1dc8f.js'],
    [ctx.next, newEntry, 'seats.91edb672.js'],
  ]) {
    replace(build, entry, 'export const load=()=>import("./' + child + '")', ctx.config);
    replace(
      build,
      'book/index.html',
      '<script type="module" src="/' + entry + '"></script>',
      ctx.config
    );
  }
  ctx.visit.requests.splice(3, 0, { pathname: '/' + oldEntry, order: 4, type: 'script' });
  ctx.visit.requests.forEach((s, i) => (s.order = i + 1));
  const steps = review(ctx).report.replay;
  assert.equal(steps[4].dependency.source, oldEntry);
  assert.equal(steps[4].dependency.index, 3);
  assert.equal(steps[4].dependency.until, 2);
  assert.equal(afterDeploy(steps, 2).current[4].path, '/assets/seats.91edb672.js');
  assert.equal(afterDeploy(steps, 3).current[4].path, '/assets/seats.39a1dc8f.js');
  assert.deepEqual(
    Array.from({ length: 7 }, (_, cut) => afterDeploy(steps, cut).broken.length),
    [0, 0, 0, 2, 1, 0, 0]
  );
  assert.equal(sweep(steps).worst, 3);
  // Keeping that bundle fixes its request but still leaves the lazy chunk at risk.
  const kept = review(ctx, { keep: [oldEntry], redirects: [] }).report.replay;
  assert.equal(sweep(kept).failing, 2);
  assert.equal(afterDeploy(kept, 0).broken.length, 0);
  assert.equal(afterDeploy(kept, 3).broken[0].path, '/assets/seats.39a1dc8f.js');
});
test('one pass over overlapping lifetimes agrees with checking every request at every cut', () => {
  for (let n = 0; n <= 65; n++) {
    const steps = Array.from({ length: n }, (_, i) => ({
      status: ['review', 'pass', 'broken', 'review', 'broken'][(i * i + n) % 5],
      path: '/' + i,
      dependency:
        i > 0 && i % 4
          ? { index: Math.floor(i / 2), successor: { path: '/new/' + i, status: 'pass' } }
          : undefined,
    }));
    const actual = sweep(steps);
    assert.equal(actual.clear + actual.failing + actual.needsReview, n + 1);
    const expanded = actual.ranges.flatMap(({ from, through, broken, review }) =>
      Array.from({ length: through - from + 1 }, (_, i) => [from + i, broken, review])
    );
    const expected = Array.from({ length: n + 1 }, (_, cut) => {
      const state = afterDeploy(steps, cut);
      const affected = state.current.flatMap((s, i) =>
        i >= cut && s.status !== 'pass' ? [i + 1] : []
      );
      assert.deepEqual([...affectedSteps(steps, cut)], affected);
      return [cut, state.broken.length, state.reviews.length];
    });
    assert.deepEqual(expanded, expected);
    assert.equal(actual.worst, expected.sort((a, b) => b[1] - a[1] || b[2] - a[2])[0][0]);
  }
});
test('adjacent releases can have the same failure count but different affected files', () => {
  const steps = [
    { path: '/', status: 'pass' },
    { path: '/a', status: 'broken' },
    { path: '/b', status: 'broken', dependency: { index: 1, successor: { status: 'pass' } } },
    {
      path: '/c',
      status: 'review',
      dependency: { index: 2, until: 0, successor: { status: 'pass' } },
    },
  ];
  assert.equal(exposure(steps[0], 0), undefined);
  assert.deepEqual(exposure(steps[3], 3), { from: 1, through: 3 });
  assert.deepEqual([...affectedSteps(steps, 0)], [2]);
  assert.deepEqual([...affectedSteps(steps, 1)], [2, 4]);
  assert.deepEqual([...affectedSteps(steps, 2)], [3, 4]);
  assert.deepEqual([...affectedSteps(steps, 3)], [4]);
  assert.deepEqual([...affectedSteps(steps, 4)], []);
});

test('an unrequested URL constructor is a review, an actual failed request remains a failure', async () => {
  const { ctx } = await example();
  replace(
    ctx.next,
    'book/index.html',
    '<script type="module">new URL("/assets/share.js", import.meta.url)</script>',
    ctx.config
  );
  const built = review({ ...ctx, old: undefined, task: 'check', visit: undefined }).report;
  const issue = built.findings.find((f) => f.path === '/assets/share.js');
  assert.equal(issue.status, 'review');
  assert.equal(issue.title, 'Constructed URL needs review');
  ctx.visit.requests.push({ type: 'script', pathname: '/assets/share.js', order: 6 });
  assert.ok(
    review(ctx).report.findings.some(
      (f) => f.path === '/assets/share.js' && f.category === 'visit' && f.status === 'broken'
    )
  );
});
test('a version marker belongs to a filename token', () => {
  for (const name of [
    'assets/page.19393927.js',
    'assets/app.facaedbe.css',
    'docs/src.9452EDB7.webp',
    'entry-DAf37xEz.js',
    'app-Qa_8Gt2E.js',
    'assets/quote-3YJ7P7AP.js',
    'assets/SHOP-OAFMA6A4.js',
    'chunk.08cafe57.min.mjs',
  ])
    assert.ok(isVersioned(name), name);
  for (const name of [
    'assets/release-v1.js',
    'assets/Catalog-release-v1.js',
    'assets/News-2026.js',
    'assets/quote-SUMMARYZ.js',
    'assets/checkout-BUILD999.js',
    'assets/main.js',
    'logo2026.jpg',
    'a093cfed/theme.css',
    'a093cfed/worker.js',
    'assets/chunk.12345.js',
    'a093cfed.html',
  ])
    assert.ok(!isVersioned(name), name);
});
