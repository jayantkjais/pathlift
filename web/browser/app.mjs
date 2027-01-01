import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBrowser } from './browser.mjs';
import { exampleFiles, sampleBuild } from '../src/example.ts';
import { zipFiles, readSelected } from '../src/files.ts';

const offline = new URL('../dist/Pathlift.html', import.meta.url).href;
const html = await readFile(fileURLToPath(offline));
const home = 'https://preview.example/';
const sample = await exampleFiles();
const controls = (p, label) => p.getByRole('button', { name: label, exact: true });
const click = async (p, label) => controls(p, label).click();
const press = async (p, label) => controls(p, label).press('Enter');
const setFile = async (p, id, name, bytes) => {
  const file = {
    name,
    mimeType: name.endsWith('.zip') ? 'application/zip' : 'text/plain',
    buffer: Buffer.from(bytes),
  };
  await p.locator('#' + id + '-picker input[type=file]:not([webkitdirectory])').setInputFiles(file);
};
async function download(page, trigger) {
  const waiting = page.waitForEvent('download');
  await trigger();
  const file = await waiting;
  assert.equal(await file.failure(), null);
  return readFile(await file.path());
}
async function checkWidth(p) {
  const dimensions = await p.evaluate(() => [
    document.documentElement.clientWidth,
    document.documentElement.scrollWidth,
  ]);
  assert.equal(dimensions[0], dimensions[1], 'horizontal page overflow');
}
const errors = [],
  network = [];
function watch(page) {
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource'))
      errors.push(msg.text().slice(0, 160));
  });
  page.setDefaultTimeout(12000);
}
async function first(p) {
  await p.locator('#trip li').first().waitFor();
  const footer = p.locator('footer');
  assert.doesNotMatch(await footer.innerText(), /\b\d+\.\d+\.\d+\b/);
  assert.equal(await footer.locator('button, a').count(), 3);
  assert.equal(await p.locator('#trip li').count(), 5);
  assert.match(await p.locator('#sample-result').innerText(), /breaks/);
  await checkWidth(p);
}
await withBrowser(async (browser, dir) => {
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [768, 1024],
    [1366, 768],
  ]) {
    const ctx = await browser.newContext({
      offline: true,
      acceptDownloads: true,
      viewport: { width, height },
      colorScheme: width < 500 ? 'dark' : 'light',
      hasTouch: width < 500,
      reducedMotion: 'reduce',
    });
    const p = await ctx.newPage();
    watch(p);
    ctx.on('request', (req) => {
      if (req.url().startsWith('http')) network.push(new URL(req.url()).origin);
    });
    await p.goto(offline + '#specimen');
    await first(p);
    const ferry = p.locator('#position');
    assert.ok(await ferry.evaluate((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight;
    }), 'The ferry link should open on the timeline');
    const jump = controls(p, 'Try the ferry example');
    assert.equal(await jump.isVisible(), width <= 940);
    if (width < 500) await jump.tap();
    else if (width <= 940) await jump.press('Enter');
    if (width <= 940) assert.equal(await p.evaluate(() => document.activeElement.id), 'position');
    await ferry.press('Home');
    assert.equal(await ferry.getAttribute('aria-valuetext'), 'Before home');
    await ferry.press('End');
    assert.match(await p.locator('#sample-result').innerText(), /finishes first/);
    await press(p, 'Reset example');
    assert.equal(await ferry.inputValue(), '3');
    if (width === 320) {
      // Enlarging type must not make the stop buttons overlap.
      await p.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await checkWidth(p);
      assert.ok(await p.locator('.stop-label').evaluateAll((labels) => {
        const boxes = labels.map((el) => el.getBoundingClientRect());
        return boxes.every((box, i) => !i || boxes[i - 1].right <= box.left || boxes[i - 1].bottom <= box.top);
      }));
      await p.evaluate(() => { document.documentElement.style.fontSize = ''; });
    }
    await p.goto('about:blank');
    await p.goto(offline + '#booking');
    const booking = p.locator('.range-field input');
    await booking.waitFor();
    assert.equal(await booking.inputValue(), '3');
    assert.ok(await booking.evaluate((el) => el === document.activeElement));
    assert.match(await p.locator('.visit-out').innerText(), /1 request fails/);
    await booking.press('ArrowLeft');
    assert.match(await p.locator('.visit-out').innerText(), /remaining paths resolve/);
    await checkWidth(p);
    await press(p, 'Check your site');
    await first(p);
    assert.equal(p.url(), offline);
    await p.goto('about:blank');
    await p.goto(offline + '#redirect');
    await p.getByText('1 item to review', { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => document.activeElement.id), 'report-title');
    assert.match(await p.locator('.case').innerText(), /Passengers following/);
    await checkWidth(p);
    await press(p, 'Try matching page');
    await p.getByText('No failures in this trial', { exact: true }).waitFor();
    await press(p, 'Check your site');
    await first(p);
    assert.equal(p.url(), offline);
    await press(p, 'Open example report');
    await p.getByText('2 failures to fix', { exact: true }).waitFor();
    // A shared example should work when the saved app opens from disk.
    await p.goto('about:blank');
    await p.goto(offline + '#rollback');
    await p.locator('#rollback-title').waitFor();
    assert.equal(await p.evaluate(() => document.activeElement.id), 'rollback-title');
    assert.match(await p.locator('.pair-count').innerText(), /3 of 15/);
    await checkWidth(p);
    await press(p, 'Check your site');
    await first(p);
    assert.equal(p.url(), offline);
    assert.match(await p.locator('#trip li').last().innerText(), /Available/);
    await p.locator('#position').press('ArrowLeft');
    assert.match(await p.locator('#sample-result').innerText(), /works/);
    await p.locator('#position').press('ArrowRight');
    if (width < 500) await p.locator('#example').tap();
    else await press(p, 'Open example report');
    await p.locator('#report-title').waitFor();
    assert.equal(await p.locator('#report-title').innerText(), '2 failures to fix');
    await checkWidth(p);
    if (width < 500) await controls(p, 'Rollback').tap();
    else await press(p, 'Rollback');
    assert.equal(await p.locator('#rollback-title').innerText(), '1 asset at risk');
    assert.equal(await p.getByRole('button', { name: 'Review patch' }).count(), 0);
    assert.match(await p.locator('.rollback-panel .pair').innerText(), /v2\.zip[\s\S]*v1\.zip/);
    assert.match(await p.locator('.pair-count').innerText(), /3 of 15/);
    const launch = p.getByRole('slider', { name: 'Deploy after this many requests' });
    const fallback = p.getByRole('slider', { name: 'Roll back after this many requests' });
    const outcome = p.locator('.rehearsal .visit-out');
    assert.match(await outcome.innerText(), /breaks after rollback/);
    assert.match(await outcome.innerText(), /91edb672/);
    const seats = p.locator('.release-rail li').nth(3);
    assert.match(await seats.innerText(), /Old/);
    assert.match(await seats.getAttribute('title'), /91edb672/);
    assert.equal(await launch.inputValue(), '2');
    assert.equal(await fallback.inputValue(), '3');
    const thumb = (input) =>
      input.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return box.left + 12 + ((box.width - 24) * (+el.value - +el.min)) / (+el.max - +el.min);
      });
    assert.ok((await thumb(fallback)) > (await thumb(launch)) + 24);
    await checkWidth(p);
    await press(p, 'Roll back after Seats');
    assert.match(await outcome.innerText(), /loads in time/);
    await press(p, 'Replay this failure');
    assert.equal(await fallback.inputValue(), '3');
    await launch.press('End');
    assert.equal(await fallback.inputValue(), '5');
    await fallback.press('Home');
    assert.equal(await launch.inputValue(), '0');
    await press(p, 'Replay request 4');
    assert.equal(await launch.inputValue(), '2');
    assert.equal(await fallback.inputValue(), '3');
    await press(p, 'Back to deployment');
    assert.equal(await p.locator('#report-title').innerText(), '2 failures to fix');
    await press(p, '1 of 6 deploy points fails');
    assert.ok(
      await p.locator('.range-field input').evaluate((el) => el === document.activeElement)
    );
    assert.match(await p.locator('.timing-legend').innerText(), /5 clear/);
    assert.match(await p.locator('.request-list .boundary').innerText(), /Deploy/);
    await p.locator('.range-field input').press('ArrowLeft');
    assert.match(await p.locator('.visit-out').innerText(), /remaining paths resolve/);
    await p.locator('.range-field input').press('ArrowRight');
    assert.match(await p.locator('.visit-out').innerText(), /1 request fails/);
    // This point has one affected request and an unrelated saved link.
    const range = p.locator('.range-field input');
    const space = await range.evaluate((el) => {
      const ring = getComputedStyle(el);
      const limit = parseFloat(ring.outlineWidth) + parseFloat(ring.outlineOffset);
      return (
        el.nextElementSibling.getBoundingClientRect().top -
        el.getBoundingClientRect().bottom -
        limit
      );
    });
    assert.ok(space >= 0, 'The focus outline overlaps the timing legend');
    await press(p, 'View affected files');
    assert.equal(await p.locator('.case').count(), 1);
    assert.match(await p.locator('.point-filter').innerText(), /Deploy after 3 of 5/);
    assert.match(await p.locator('.case').innerText(), /Only after request 3/);
    await press(p, 'Replay request 4');
    assert.equal(await range.inputValue(), '3');
    assert.ok(await range.evaluate((el) => el === document.activeElement));
    await click(p, 'View affected files');
    await click(p, 'Show all findings');
    assert.equal(await p.locator('.case').count(), 2);
    await checkWidth(p);
    await click(p, 'Test a URL');
    await p.locator('.trace-form input').fill('/tickets/');
    await press(p, 'Test path');
    await p.locator('#trace-result .broken').waitFor();
    await click(p, 'Coverage');
    assert.match(await p.locator('.panel').innerText(), /recorded visit/i);
    await checkWidth(p);
    await click(p, 'Findings');
    await p
      .getByRole('button', { name: /Keep previous file/ })
      .first()
      .click();
    await p.getByText('1 failure to fix', { exact: true }).waitFor();
    // A reachable homepage should not make every moved page look repaired.
    const redirect = p.locator('.redirect input');
    assert.equal(await redirect.inputValue(), '/fares/');
    await redirect.fill('/');
    await click(p, 'Try redirect');
    await p.getByText('1 item to review', { exact: true }).waitFor();
    assert.match(await p.locator('.case').innerText(), /This link may open the wrong page/);
    assert.match(await p.locator('.case .paths').innerText(), /\/fares\//);
    await checkWidth(p);
    await click(p, 'Test a URL');
    await press(p, 'Test path');
    await p.locator('#trace-result .review').waitFor();
    assert.match(await p.locator('#trace-result').innerText(), /\/fares\//);
    await click(p, 'Findings');
    await press(p, 'Try matching page');
    await p.getByText('No failures in this trial', { exact: true }).waitFor();
    await checkWidth(p);
    await click(p, 'Test a URL');
    await press(p, 'Test path');
    await p.locator('#trace-result .pass').waitFor();
    assert.match(await p.locator('#trace-result').innerText(), /fares\/index.html/);
    await p.locator('.plan').getByRole('button', { name: 'Review patch' }).click();
    const patch = await download(p, () => click(p, 'Download patch ZIP'));
    const restored = await readSelected(
      [new File([patch], 'patch.zip')],
      new Set(['_redirects', 'assets/seats.39a1dc8f.js'])
    );
    assert.equal(new TextDecoder().decode(restored.get('_redirects')), '/tickets/ /fares/ 301\n');
    assert.deepEqual(
      restored.get('assets/seats.39a1dc8f.js'),
      sample.old.get('assets/seats.39a1dc8f.js')
    );
    const report = JSON.parse((await download(p, () => click(p, 'Save JSON'))).toString('utf8'));
    assert.equal(report.totals.broken, 0);
    assert.equal(report.plan.previous.broken, 2);
    assert.equal(report.schema, 1);
    assert.equal(report.timing.clear, 6);
    assert.equal(report.rollback.broken, 1);
    assert.equal(report.rollback.timing.exposed, 3);
    await click(p, 'Rollback');
    assert.match(await p.locator('.rollback-panel .inline-warning').innerText(), /Trial active/);
    await click(p, 'Deployment');
    assert.equal(await p.locator('#report-title').innerText(), 'No failures in this trial');
    assert.equal(await p.locator('#trace-result .pass').count(), 1);
    assert.equal(report.plan.originalTiming.failing, 1);
    await click(p, 'Visit replay');
    assert.equal(await p.locator('.timing-jump').innerText(), 'Visit replay · 6 of 6 clear');
    assert.equal(await p.locator('.visit-panel h2').innerText(), 'Alder Ferry booking');
    await checkWidth(p);
    await click(p, 'Undo all changes');
    await p.getByText('2 failures to fix', { exact: true }).waitFor();
    await click(p, 'Start over');
    await first(p);
    await click(p, 'Guide');
    await p.locator('#guide[open]').waitFor();
    await checkWidth(p);
    await p.keyboard.press('Escape');
    await p.locator('#theme').click();
    await ctx.close();
    console.log(width, 'px · offline replay, patch, URL, keyboard and reset passed');
  }
  assert.deepEqual(network, []);
  const ctx = await browser.newContext({
    offline: true,
    viewport: { width: 1220, height: 840 },
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  watch(page);
  const requests = [];
  await ctx.route('**/*', async (route) => {
    const request = route.request();
    requests.push(request.url());
    if (request.url() === home) return route.fulfill({ body: html, contentType: 'text/html' });
    if (request.url() === 'https://alder.example/') {
      assert.equal(request.headers().cookie, undefined);
      assert.equal(request.headers().referer, undefined);
      return route.fulfill({
        body: Buffer.from(sample.old.get('index.html')),
        contentType: 'text/html',
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }
    return route.abort();
  });
  await page.goto(home);
  await first(page);
  await click(page, 'Check build');
  assert.match(await page.locator('#notice').innerText(), /Choose your new site/);
  await setFile(page, 'new', 'release.zip', sample.candidate);
  await page.locator('#prior-option summary').click();
  await setFile(page, 'old', 'old.zip', sample.previous);
  await page.locator('#visit-option summary').click();
  const har = JSON.parse(sample.recording);
  har.log.entries[3].request.url += '?do_not_export=this_secret';
  har.log.entries[3].request.headers = [{ name: 'Authorization', value: 'never_include_this' }];
  await setFile(page, 'har', 'checkout.har', JSON.stringify(har));
  await click(page, 'Compare releases');
  await page.locator('#report-title').waitFor();
  const data = await download(page, () => click(page, 'Save JSON'));
  assert.equal(JSON.parse(data).totals.broken, 2);
  assert.doesNotMatch(
    data.toString(),
    /this_secret|never_include_this|request\.headers|do_not_export/
  );
  assert.deepEqual(requests, [home]);
  await click(page, 'Edit inputs');
  await page.locator('#previous-mode label').filter({ hasText: 'Live URL' }).click();
  await page.locator('#published').fill('https://alder.example/');
  await click(page, 'Read homepage and check');
  await page.locator('#workspace .inline-warning').first().waitFor();
  assert.match(await page.locator('#workspace').innerText(), /Partial comparison/);
  assert.equal(await controls(page, 'Rollback').count(), 0);
  assert.deepEqual(requests, [home, 'https://alder.example/']);
  await click(page, 'Start over');
  await first(page);
  // Query strings can distinguish an HTML response from a script at the same path.
  // Ask for both. An excluded entry must not shift the deployment slider.
  const entries = ['document', 'fetch', 'script', 'image'].map((kind) => ({
    _resourceType: kind,
    request: { method: 'GET', url: 'https://alder.example/?as=' + kind },
    response: { status: 200 },
  }));
  await setFile(page, 'new', 'release.zip', sample.candidate);
  await page.locator('#visit-option summary').click();
  await setFile(page, 'har', 'mixed.har', JSON.stringify({ log: { entries } }));
  await page.locator('#check').click();
  await page.locator('#report-title').waitFor();
  assert.equal(await page.locator('#report-title').innerText(), '2 failures to fix');
  const report = JSON.parse(await download(page, () => click(page, 'Save JSON')));
  assert.deepEqual(
    report.replay.map((step) => step.order),
    [1, 3, 4]
  );
  assert.deepEqual(report.findings.map((item) => item.visitStep).sort(), [2, 3]);
  assert.equal(report.timing.total, 4);
  await click(page, 'Replay request 3');
  assert.equal(await page.locator('.range-field input').inputValue(), '2');
  assert.match(await page.locator('.request-list .boundary').innerText(), /HAR entry 4/);
  await click(page, 'View affected files');
  assert.equal(await page.locator('.case').count(), 1);
  assert.match(await page.locator('.case').innerText(), /Asset points to HTML/);
  await click(page, 'Start over');
  await first(page);
  const unrelated = await zipFiles(
    new Map([['index.html', new TextEncoder().encode('<title>Winter jackets</title>')]])
  );
  await setFile(page, 'new', 'candidate.zip', unrelated);
  await page.locator('#prior-option summary').click();
  await setFile(page, 'old', 'previous.zip', sample.previous);
  await click(page, 'Compare releases');
  await page.locator('#mismatch-title').waitFor();
  await click(page, 'Review files');
  await click(page, 'Compare releases');
  await click(page, 'Compare anyway');
  await page.locator('#report-title').waitFor();
  assert.match(await page.locator('#workspace .inline-warning').first().innerText(), /mismatch/);
  await click(page, 'Start over');
  await first(page);
  const root = join(dir, 'candidate');
  await mkdir(root);
  const files = sampleBuild(false);
  for (const [path, bytes] of files) {
    const doc = join(root, path);
    await mkdir(join(doc, '..'), { recursive: true });
    await writeFile(doc, bytes);
  }
  await page.locator('#new-picker input[webkitdirectory]').setInputFiles(root);
  await page.locator('#new-picker .path-name').waitFor();
  await click(page, 'Check build');
  await page.locator('#report-title').waitFor();
  assert.equal(await page.locator('#report-title').innerText(), 'No failures found');
  await click(page, 'Start over');
  await first(page);
  const suspicious = new TextEncoder().encode(
    '<title>Local test</title><script>fetch("https://no-network.example/")</script><a href="/not-here.png">Image</a>'
  );
  await setFile(
    page,
    'new',
    '<img src=x onerror=alert()>.zip',
    await zipFiles(new Map([['index.html', suspicious]]))
  );
  await click(page, 'Check build');
  await page.locator('#report-title').waitFor();
  assert.match(await page.locator('.pair').textContent(), /<img src=x/);
  assert.equal(await page.locator('#workspace img').count(), 0);
  assert.deepEqual(requests, [home, 'https://alder.example/']);
  await ctx.close();
  assert.deepEqual(errors, []);
  console.log(
    'ZIP, comparison, HAR redaction, live homepage, identity gate, folder picker and inert input passed'
  );
});
