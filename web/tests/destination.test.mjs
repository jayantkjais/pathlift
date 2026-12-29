import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze } from '../src/analyze.ts';
import { configFor, defaults } from '../src/config.ts';
import { example, samplePaths } from '../src/example.ts';
import { review } from '../src/report.ts';

const page = (label, body = '', lang = 'en') =>
  '<html lang="' + lang + '"><title>' + label + ' · Rail</title><h1>' + label + '</h1>' + body;
const home = page('Station guide');
const tickets = page('Adult fares', '<p id="passes">Passes cost £20</p>');
const prices = page('Adult fares', '<p id="passes">Passes cost £22</p>');
const destination = '/guide/prices/';
const oldLink = '/guide/tickets/';
function analyzePair(before, after, watch = oldLink) {
  const settings = { ...defaults, address: 'https://rail.example/guide/', mustWork: watch };
  const config = configFor(settings.address, settings.host);
  function make(source) {
    const files = new Map(
      Object.entries({ 'index.html': home, '404.html': page('Page not found'), ...source }).map(
        ([path, text]) => [path, { path, text, size: Buffer.byteLength(text) }]
      )
    );
    const site = { files, name: 'rail', notes: [] };
    return { site, scan: analyze(site, config) };
  }
  return { settings, config, old: make(before), next: make(after), task: 'compare', demo: false };
}

test('a valid redirect to the homepage still needs review if the original page exists elsewhere', async () => {
  const { ctx } = await example();
  const plan = (to) =>
    review(ctx, { keep: [samplePaths[3].slice(1)], redirects: [{ from: '/tickets/', to }] });
  for (const to of ['/', '/confirmed/']) {
    const { report, resolver } = plan(to);
    assert.equal(report.totals.broken, 0);
    assert.equal(report.totals.review, 1);
    assert.equal(report.findings[0].category, 'saved');
    assert.equal(report.findings[0].title, 'This link may open the wrong page');
    assert.deepEqual(report.findings[0].alternative, { path: '/fares/', evidence: 'bytes' });
    assert.equal(report.findings[0].redirect, undefined);
    assert.equal(report.findings[0].retryRedirect, '/fares/');
    const traced = resolver.inspect('/tickets/');
    assert.equal(traced.status, 'review');
    assert.equal(traced.alternative.path, '/fares/');
    assert.equal(traced.end, to);
    assert.equal(resolver.trace('/tickets/').status, 'pass', 'the route itself works');
  }
  const repaired = plan('/fares/');
  assert.equal(repaired.report.totals.review, 0);
  assert.equal(repaired.resolver.inspect('/tickets/').status, 'pass');
});

test('a reused address can drift without any redirect and appears once across all inputs', () => {
  const ctx = analyzePair(
    { 'tickets/index.html': tickets },
    { 'tickets/index.html': page('Group travel'), 'prices/index.html': prices }
  );
  ctx.visit = {
    origin: 'https://rail.example',
    requests: [{ order: 1, pathname: oldLink, type: 'document' }],
    notes: [],
    skipped: 0,
  };
  const { report, resolver } = review(ctx);
  assert.equal(report.findings.length, 1);
  const f = report.findings[0];
  assert.equal(f.alsoInVisit, true);
  assert.equal(f.visitStep, 1);
  assert.equal(f.after, 'tickets/index.html');
  for (const check of [
    f,
    report.watches[0],
    report.replay[0],
    resolver.inspect('https://rail.example' + oldLink),
  ]) {
    assert.equal(check.status, 'review');
    assert.deepEqual(check.alternative, { path: destination, evidence: 'heading' });
  }
  assert.equal(report.timing.needsReview, 1);
  assert.equal(resolver.inspect(destination).status, 'pass');
});

test('ambiguous matches, translations, renamed pages and ordinary price edits do not trip the check', () => {
  for (const after of [
    { 'tickets/index.html': prices },
    { 'tickets/index.html': page('Fares today') },
    { 'tickets/index.html': home, 'prices/index.html': page('Adult fares', '', 'fr') },
    { 'tickets/index.html': home, 'prices/index.html': prices, 'other.html': prices },
    {
      'tickets/index.html': home,
      'prices/index.html': prices,
      _redirects: destination + ' /guide/ 302',
    },
    { 'prices/index.html': prices, _redirects: oldLink + ' ' + destination + ' 301' },
  ]) {
    const { resolver } = review(analyzePair({ 'tickets/index.html': tickets }, after));
    assert.equal(resolver.inspect(oldLink).status, 'pass', JSON.stringify(after));
  }
});

test('the proposed destination must serve the same section and respect the deployment prefix', () => {
  const ctx = analyzePair(
    { 'tickets/index.html': tickets },
    {
      'tickets/index.html': page('Contact', '<p id="passes">Department</p>'),
      'prices/index.html': prices,
    },
    oldLink + '#passes'
  );
  const result = review(ctx);
  assert.equal(result.report.watches[0].alternative.path, destination + '#passes');
  assert.equal(
    result.resolver.inspect(oldLink + '#passes').alternative.path,
    destination + '#passes'
  );
  assert.equal(result.resolver.inspect(oldLink + '#missing').status, 'broken');
  const noID = analyzePair(
    { 'tickets/index.html': tickets },
    {
      'tickets/index.html': page('Contact', '<p id="passes">Department</p>'),
      'prices/index.html': page('Adult fares'),
    }
  );
  assert.equal(review(noID).resolver.inspect(oldLink + '#passes').alternative, undefined);
});

test('a candidate conflicted by an existing routing rule never gets a new trial source', () => {
  const ctx = analyzePair(
    { 'tickets/index.html': tickets },
    { 'prices/index.html': prices, _redirects: oldLink + ' /guide/ 302' }
  );
  const { report } = review(ctx);
  assert.equal(report.findings[0].status, 'review');
  assert.equal(report.findings[0].alternative.path, destination);
  assert.equal(report.findings[0].redirect, undefined);
  assert.match(report.findings[0].via, /302/);
});

test('a repeated heading in the previous site cannot identify which of two pages moved', () => {
  const ctx = analyzePair(
    { 'tickets/index.html': tickets, 'duplicate.html': tickets },
    { 'tickets/index.html': home, 'prices/index.html': prices }
  );
  assert.equal(review(ctx).resolver.inspect(oldLink).status, 'pass');
});

test('only complete builds allow a page match and recording asset types stay separate', () => {
  const ctx = analyzePair(
    { 'tickets/index.html': tickets },
    { 'tickets/index.html': home, 'prices/index.html': prices }
  );
  for (const task of ['page', 'live', 'check']) {
    const { report, resolver } = review({ ...ctx, task });
    assert.equal(report.watches[0].status, 'pass');
    assert.equal(resolver.inspect(oldLink).status, 'pass');
  }
  ctx.visit = {
    origin: 'https://rail.example',
    requests: ['document', 'script'].map((type, i) => ({ type, pathname: oldLink, order: i + 1 })),
    notes: [],
    skipped: 0,
  };
  const { report } = review(ctx);
  assert.deepEqual(
    report.replay.map((x) => x.status),
    ['review', 'broken']
  );
  assert.equal(report.replay[1].alternative, undefined);
});

test('the report keeps match evidence but never offers a rule that cannot be applied', () => {
  const longSegment = 'a'.repeat(190);
  for (const p of ['terms#annual', 'rates*test', Array(6).fill(longSegment).join('/')]) {
    const ctx = analyzePair({ 'tickets/index.html': tickets }, { [p + '/index.html']: prices });
    const initial = review(ctx).report.findings.find((f) => f.path === oldLink);
    assert.deepEqual(initial.redirect, { from: oldLink, to: '' });
    const warning = review(ctx, {
      redirects: [{ from: oldLink, to: '/guide/' }],
      keep: [],
    }).report.findings.find((f) => f.path === oldLink);
    assert.equal(warning.status, 'review');
    assert.ok(warning.alternative);
    assert.equal(warning.retryRedirect, undefined);
  }
});

test('keeping an older copy in an archive does not discredit an ordinary edit to the original', async () => {
  const { ctx } = await example();
  const original = ctx.old.site.files.get('tickets/index.html');
  ctx.next.site.files.set('tickets/index.html', {
    ...original,
    text: original.text.replace('£8', '£9'),
    digest: 'changed',
  });
  ctx.next.scan = analyze(ctx.next.site, ctx.config);
  const { resolver } = review(ctx);
  assert.equal(resolver.inspect('/tickets/').status, 'pass');
});
