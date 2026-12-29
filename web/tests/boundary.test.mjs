import test from 'node:test';
import assert from 'node:assert/strict';
import { afterDeploy, criticalCut } from '../src/boundary.ts';
import { review } from '../src/report.ts';
import { example, samplePaths } from '../src/example.ts';
import { analyze } from '../src/analyze.ts';

test('the customer only loses seat choice between loading the old page and choosing a seat', async () => {
  const { ctx } = await example();
  const { report: r } = review(ctx);
  const original = structuredClone(r.replay);
  assert.equal(criticalCut(r.replay), 3);
  assert.equal(r.replay[3].dependency.index, 2);
  assert.equal(r.replay[3].dependency.source, 'book/index.html');
  assert.equal(r.replay[3].dependency.line, 7);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((i) => afterDeploy(r.replay, i).broken.length),
    [0, 0, 0, 1, 0, 0]
  );
  assert.equal(afterDeploy(r.replay, 1).current[3].path, '/assets/seats.91edb672.js');
  assert.equal(afterDeploy(r.replay, 3).current[3].path, samplePaths[3]);
  assert.deepEqual(r.replay, original);
  const after = review(ctx, { redirects: [], keep: [samplePaths[3].slice(1)] }).report;
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((i) => afterDeploy(after.replay, i).broken.length),
    [0, 0, 0, 0, 0, 0]
  );
});
test('ambiguous script replacements cannot mask a missing file', async () => {
  const { ctx } = await example();
  const doc = ctx.next.site.files.get('book/index.html');
  doc.text += '<script type="module">import("/another.js")</script>';
  ctx.next.scan = analyze(ctx.next.site, ctx.config);
  const { report } = review(ctx);
  assert.equal(report.replay[3].dependency.successor, undefined);
  assert.equal(afterDeploy(report.replay, 0).broken.length, 1);
});
test('a recording without source files never claims to know the replacement', async () => {
  const { ctx } = await example();
  const { report } = review({ ...ctx, old: undefined, task: 'check' });
  assert.equal(report.replay[3].dependency, undefined);
  assert.equal(afterDeploy(report.replay, 0).broken.length, 1);
  assert.equal(report.findings[0].retain, undefined);
});
test('the lazy dependency is still found without recording a visit', async () => {
  const { ctx } = await example();
  const { report } = review({ ...ctx, visit: undefined });
  const risk = report.findings.find((f) => f.category === 'tab');
  assert.equal(risk.path, samplePaths[3]);
  assert.equal(risk.file, 'book/index.html');
  assert.equal(risk.attr, 'import()');
  assert.equal(report.totals.broken, 2);
});
