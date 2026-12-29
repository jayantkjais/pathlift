import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withBrowser } from './browser.mjs';
import {
  ZipReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
} from '@zip.js/zip.js/lib/zip-core-native.js';
import { configFor, defaults } from '../src/config.ts';
import { readFolder } from '../src/files.ts';
import { review } from '../src/report.ts';
import { analyze as scan } from '../src/analyze.ts';
import { patchZip } from '../src/trial.ts';
import { parseVisit } from '../src/visit.ts';

const origin = 'https://shop.example.org';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const shippingPath = '/shipping';
const deliveryPath = '/delivery';
const priorScript = 'assets/quote-a13be92c.js';
const nextScript = 'assets/quote-b28df71e.js';

function page(title, heading, path, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<link rel="canonical" href="${origin}${path}"><meta property="og:site_name" content="North Harbor Supply">
<link rel="icon" href="data:,"></head><body><h1>${heading}</h1>${body}</body></html>`;
}

function build(version, bookmark, chunk) {
  const home = page(
    'North Harbor Supply',
    'North Harbor Supply',
    '/',
    `
<a href="${bookmark}">Delivery times</a>
<button id="quote" data-build="${version}">Get quote</button>
<p id="result" role="status">Ready</p>
<script type="module">
  const button = document.querySelector('#quote');
  const result = document.querySelector('#result');
  button.addEventListener('click', async () => {
    result.textContent = 'Loading';
    try {
      const quote = await import('/${chunk}');
      result.textContent = quote.message;
    } catch {
      result.textContent = 'Quote unavailable';
    }
  });
  button.dataset.ready = 'yes';
</script>`
  );
  const detail = page(
    'North Harbor Supply delivery times',
    'Delivery times and service areas',
    bookmark,
    '<p>Standard delivery takes three business days.</p>'
  );
  const module = `export const message = "Quote ready from release ${version}";`;
  return new Map([
    ['index.html', encoder.encode(home)],
    ['404.html', encoder.encode('<h1>Not found</h1>')],
    [bookmark.slice(1) + '.html', encoder.encode(detail)],
    [chunk, encoder.encode(module)],
  ]);
}

const a = build('A', shippingPath, priorScript);
const b = build('B', deliveryPath, nextScript);

function folder(name, entries) {
  return Array.from(entries, ([path, data]) => {
    const file = new File([data], path.split('/').at(-1));
    Object.defineProperty(file, 'webkitRelativePath', { value: name + '/' + path });
    return file;
  });
}

async function unzipPatch(bytes) {
  const zip = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false,
    strictness: 'strict',
    checkCrc32: true,
  });
  try {
    const files = new Map();
    for await (const entry of zip.getEntriesGenerator()) {
      assert.equal(entry.directory || entry.symlink, false);
      files.set(entry.filename, await entry.getData(new Uint8ArrayWriter()));
    }
    return files;
  } finally {
    await zip.close();
  }
}

function response(files, address) {
  const headers = { 'cache-control': 'no-store' };
  const redirects = decoder.decode(files.get('_redirects')).trim();
  for (const rule of redirects ? redirects.split('\n') : []) {
    const [from, to, status] = rule.split(' ');
    assert.equal(status, '301');
    if (from === address.pathname) {
      return { status: 301, headers: { ...headers, location: to }, body: Buffer.alloc(0) };
    }
  }
  const path = address.pathname.slice(1);
  const target = path === '' ? 'index.html' : path.includes('.') ? path : path + '.html';
  const body = files.get(target);
  if (!body) return { status: 404, headers, body: Buffer.from('Not found') };
  headers['content-type'] = target.endsWith('.html')
    ? 'text/html; charset=utf-8'
    : 'application/javascript; charset=utf-8';
  return { status: 200, headers, body: Buffer.from(body) };
}

async function intercept(context, deployment) {
  await context.route('**/*', async (route) => {
    const address = new URL(route.request().url());
    if (address.origin !== origin) return route.abort();
    await route.fulfill(response(deployment(), address));
  });
}

async function openBookmark(context, deployment) {
  // Playwright routing skips subsequent redirect hops. Intercept raw CDP
  // requests here so Chromium can complete the browser-controlled redirect offline.
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  session.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const address = new URL(request.url);
    if (address.origin !== origin) {
      await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    const { status, headers, body } = response(deployment(), address);
    await session.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: status,
      body: body.toString('base64'),
      responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
    });
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return page;
}

async function openHome(context, version) {
  const page = await context.newPage();
  assert.equal((await page.goto(origin + '/')).status(), 200);
  await page.locator(`#quote[data-ready="yes"][data-build="${version}"]`).waitFor();
  return page;
}

async function quote(page) {
  await page.locator('#quote').click();
  await page.waitForFunction(
    () => !['Ready', 'Loading'].includes(document.querySelector('#result').textContent)
  );
  return page.locator('#result').textContent();
}

await withBrowser(async (browser, dir) => {
  const harPath = join(dir, 'visit.har');
  let deployment = a;
  const recorded = await browser.newContext({
    offline: true,
    serviceWorkers: 'block',
    recordHar: { path: harPath, mode: 'full', content: 'omit' },
  });
  let resultA;
  try {
    await intercept(recorded, () => deployment);
    const visit = await openHome(recorded, 'A');
    resultA = await quote(visit);
    assert.equal(resultA, 'Quote ready from release A');
    assert.equal((await visit.goto(origin + shippingPath)).status(), 200);
  } finally {
    await recorded.close();
  }

  const ctx = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const bookmarks = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  try {
    await intercept(ctx, () => deployment);
    const oldTabBefore = await openHome(ctx, 'A');
    const oldTabAfter = await openHome(ctx, 'A');
    deployment = b;

    const chunkResponse = oldTabBefore.waitForResponse(origin + '/' + priorScript);
    const resultBefore = await quote(oldTabBefore);
    assert.equal((await chunkResponse).status(), 404);
    assert.equal(resultBefore, 'Quote unavailable');
    const fresh = await openHome(ctx, 'B');
    const resultB = await quote(fresh);
    assert.equal(resultB, 'Quote ready from release B');
    const bookmark = await openBookmark(bookmarks, () => deployment);
    assert.equal((await bookmark.goto(origin + shippingPath)).status(), 404);

    const harText = await readFile(harPath, 'utf8');
    const settings = { ...defaults, address: origin, mustWork: shippingPath };
    const config = configFor(origin, settings.host);
    const priorFiles = folder('release-a', a);
    const oldSite = await readFolder(priorFiles);
    const nextSite = await readFolder(folder('release-b', b));
    const visit = parseVisit(harText, config);
    assert.deepEqual(
      visit.requests.map(({ pathname, type }) => [pathname, type]),
      [
        ['/', 'document'],
        ['/' + priorScript, 'script'],
        [shippingPath, 'document'],
      ]
    );
    const comparison = {
      task: 'compare',
      demo: false,
      config,
      settings,
      visit,
      old: { site: oldSite, scan: scan(oldSite, config) },
      next: { site: nextSite, scan: scan(nextSite, config) },
    };
    const { report } = review(comparison);
    assert.equal(report.identity.hold, false);
    assert.equal(
      report.findings.some((f) => f.category === 'build' && f.status === 'broken'),
      false
    );
    const retained = report.findings.find((f) => f.retain && f.category === 'visit');
    const redirect = report.findings.find((f) => f.redirect && f.category === 'saved');
    assert.equal(report.totals.broken, 2);
    assert.equal(redirect.alsoInVisit, true);
    assert.equal(report.timing.total, 4);
    assert.equal(report.timing.worst, 1);
    assert.equal(retained?.retain.file, priorScript);
    assert.deepEqual(redirect?.redirect, { from: shippingPath, to: deliveryPath });
    const trial = { keep: [retained.retain.file], redirects: [redirect.redirect] };
    const { report: improved } = review(comparison, trial, report.totals);
    assert.equal(improved.totals.broken, 0);
    assert.equal(improved.timing.clear, 4);
    assert.equal(improved.replay.find((r) => r.path === '/' + priorScript)?.preserved, true);
    assert.equal(improved.replay.find((r) => r.path === shippingPath)?.end, deliveryPath);
    assert.equal(improved.totals.review, 0);
    const patch = await patchZip(comparison, trial, priorFiles);
    const files = await unzipPatch(patch);
    assert.deepEqual([...files.keys()].sort(), ['_redirects', priorScript]);
    assert.deepEqual(new Uint8Array(files.get(priorScript)), a.get(priorScript));
    assert.equal(decoder.decode(files.get('_redirects')), '/shipping /delivery 301\n');
    deployment = new Map([...b, ...files]);

    const restoredResponse = oldTabAfter.waitForResponse(origin + '/' + priorScript);
    const resultAfter = await quote(oldTabAfter);
    assert.equal((await restoredResponse).status(), 200);
    assert.equal(resultAfter, 'Quote ready from release A');
    const newTabAfter = await openHome(ctx, 'B');
    const freshAfter = await quote(newTabAfter);
    assert.equal(freshAfter, 'Quote ready from release B');
    const restoredBookmark = await bookmark.goto(origin + shippingPath);
    assert.equal(restoredBookmark.status(), 200);
    assert.equal(restoredBookmark.request().redirectedFrom()?.url(), origin + shippingPath);
    assert.equal(bookmark.url(), origin + deliveryPath);
    await bookmark.getByRole('heading', { name: 'Delivery times and service areas' }).waitFor();
    const retry = await quote(oldTabBefore);

    // After repairing A → B, B → A is still a different risk. A quote
    // opened on the new site asks for the new file after A has returned.
    const rb = improved.rollback;
    assert.equal(rb.broken, 1);
    assert.equal(rb.findings[0].path, '/' + nextScript);
    assert.equal(rb.timing.exposed, 1);
    assert.deepEqual(rb.findings[0].window, { latestDeploy: 0, sourceStep: 1, requestStep: 2 });
    const awaitingQuote = await openHome(ctx, 'B');
    const protectedQuote = await openHome(ctx, 'B');
    deployment = a;
    const missing = awaitingQuote.waitForResponse(origin + '/' + nextScript);
    const rolledBack = await quote(awaitingQuote);
    assert.equal((await missing).status(), 404);
    assert.equal(rolledBack, 'Quote unavailable');
    assert.equal(await quote(await openHome(ctx, 'A')), 'Quote ready from release A');
    // Use a synthetic fallback with the verified B asset to check the
    // prediction. Pathlift does not alter a production rollback target.
    deployment = new Map([...a, [nextScript, b.get(nextScript)]]);
    const restoredSite = await readFolder(folder('fallback', deployment));
    const fallback = review(
      { ...comparison, old: { site: restoredSite, scan: scan(restoredSite, config) } },
      trial
    );
    assert.equal(fallback.report.rollback.broken, 0);
    assert.equal(fallback.report.rollback.timing.exposed, 0);
    const served = protectedQuote.waitForResponse(origin + '/' + nextScript);
    const rolledBackWithFile = await quote(protectedQuote);
    assert.equal((await served).status(), 200);
    assert.equal(rolledBackWithFile, 'Quote ready from release B');
    console.log(
      JSON.stringify(
        {
          realChromium: browser.version(),
          capturedRequests: visit.requests,
          oldVisit: resultA,
          freshRelease: resultB,
          freshTabOnPatchedB: freshAfter,
          oldTabOnB: resultBefore,
          oldTabOnPatchedB: resultAfter,
          retriedFailedTab: retry,
          rollback: {
            file: rb.findings[0].path,
            timing: rb.timing,
            rolledBack,
            rolledBackWithFile,
          },
          bookmark: { before: 404, after: 200, destination: bookmark.url() },
          findings: report.findings.map(({ category, path, title }) => ({ category, path, title })),
          before: report.totals,
          after: improved.totals,
          patchEntries: [...files.keys()],
          patchSize: patch.byteLength,
        },
        null,
        2
      )
    );
  } finally {
    await bookmarks.close();
    await ctx.close();
  }
});
