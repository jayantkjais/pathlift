import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVisit } from '../src/visit.ts';

const settings = {
  url: 'https://example.test/guide/',
  knownOrigin: true,
  clean: true,
  cloudflare: true,
};
const inferSettings = { ...settings, url: 'https://pathlift.invalid/guide/', knownOrigin: false };

function entry(url, resource, { method = 'GET', status = 200, mime, headers = [] } = {}) {
  return {
    _resourceType: resource,
    request: { method, url, headers },
    response: { status, content: { mimeType: mime } },
  };
}

function har(entries) {
  return JSON.stringify({ log: { version: '1.2', entries } });
}

test('selects same-origin successful member requests in original HAR order', () => {
  const input = har([
    entry('https://on-other-site.test/guide/main.js', 'script'),
    entry('https://example.test/guide/old?private=one#part', 'document'),
    entry('https://example.test/guide/app.css?private=two', 'stylesheet'),
    entry('https://example.test/guide/app.css#fragment', 'stylesheet', { status: 304 }),
    entry('https://example.test/guide/lazy-ä.mjs', 'script', { status: 304 }),
    entry('https://example.test/guide/lazy-%c3%a4.mjs', 'script'),
    entry('https://example.test/guide/images/gallery.webp', 'image', { status: 206 }),
    entry('https://example.test/guide/bad.woff2', 'font', { status: 404 }),
    entry('http://example.test/guide/insecure.png', 'image'),
    entry('https://example.test:3000/guide/other-port.png', 'image'),
    entry('https://example.test/guide-old/wrong-prefix.png', 'image'),
    entry('https://example.test/guide', 'document'),
  ]);

  const visit = parseVisit(input, settings);
  assert.equal(visit.origin, 'https://example.test');
  assert.deepEqual(visit.requests, [
    { pathname: '/guide/old', type: 'document', order: 2 },
    { pathname: '/guide/app.css', type: 'style', order: 3 },
    { pathname: '/guide/lazy-%C3%A4.mjs', type: 'script', order: 5 },
    { pathname: '/guide/images/gallery.webp', type: 'image', order: 7 },
    { pathname: '/guide', type: 'document', order: 12 },
  ]);
  assert.equal(visit.skipped, 7);
  assert.match(visit.notes[0], /^7 HAR entries/);
});

test('supports Firefox exports through fetch metadata, MIME types, and cached asset extensions', () => {
  const input = har([
    entry('https://example.test/guide', undefined, {
      headers: [
        { name: 'Sec-Fetch-Dest', value: 'document' },
        { name: 'Sec-Fetch-Mode', value: 'navigate' },
      ],
    }),
    entry('https://example.test/guide/styles', undefined, { mime: 'text/css; charset=UTF-8' }),
    entry('https://example.test/guide/worker', undefined, {
      headers: [{ name: 'sec-fetch-dest', value: 'worker' }],
    }),
    entry('https://example.test/guide/web.woff2', undefined, { status: 304 }),
    entry('https://example.test/guide/preview', undefined, { mime: 'image/jpeg' }),
    entry('https://example.test/guide/teaser', undefined, { mime: 'video/mp4' }),
    entry('https://example.test/guide/site.webmanifest', undefined, {
      mime: 'application/manifest+json',
    }),
    entry('https://example.test/guide/download.pdf', undefined, { mime: 'application/pdf' }),
  ]);

  const visit = parseVisit('\uFEFF' + input, inferSettings);
  assert.equal(visit.origin, 'https://example.test');
  assert.deepEqual(
    visit.requests.map(({ type }) => type),
    ['document', 'style', 'script', 'font', 'image', 'media', 'manifest', 'other']
  );
  assert.equal(visit.skipped, 0);
  assert.match(visit.notes[0], /first successful page navigation/);
});

test('filters background, dynamic, non-GET and failed requests even with asset-like paths', () => {
  const input = har([
    entry('https://example.test/guide/index.html', 'document'),
    entry('https://example.test/guide/xhr.png', 'xhr', { mime: 'image/png' }),
    entry('https://example.test/guide/fetch.css', 'fetch', { mime: 'text/css' }),
    entry('https://example.test/guide/beacon-asset.png', 'ping'),
    entry('https://example.test/guide/event.css', 'eventsource'),
    entry('https://example.test/guide/api/logo.png', 'image'),
    entry('https://example.test/guide/telemetry/v1', 'image'),
    entry('https://example.test/guide/favicon.ico', undefined, {
      mime: 'image/x-icon',
      headers: [{ name: 'Sec-Fetch-Dest', value: 'empty' }],
    }),
    entry('https://example.test/guide/not-a-download', 'other', { mime: 'application/json' }),
    entry('https://example.test/guide/oauth/callback', 'document'),
    entry('https://example.test/guide/upload.html', 'document', { method: 'POST', status: 201 }),
    entry('https://example.test/guide/redirection', 'document', { status: 302 }),
    entry('https://example.test/guide/fail.js', 'script', { status: 500 }),
    entry('https://example.test/guide/partial', 'document', { status: 200.5 }),
    null,
  ]);
  const visit = parseVisit(input, settings);
  assert.deepEqual(visit.requests, [{ pathname: '/guide/index.html', type: 'document', order: 1 }]);
  assert.equal(visit.skipped, 14);
});

test('infers from the first successful document, not an asset or preloaded iframe', () => {
  const input = har([
    entry('https://assets.test/guide/first.png', 'image'),
    entry('https://frame.test/guide/frame.html', 'document', {
      headers: [{ name: 'Sec-Fetch-Dest', value: 'iframe' }],
    }),
    entry('https://example.test/guide/first.css', 'stylesheet'),
    entry('https://example.test/guide/old-document', 'document', { status: 301 }),
    entry('https://example.test/guide/new-document', undefined, { mime: 'text/html' }),
  ]);
  const visit = parseVisit(input, inferSettings);
  assert.equal(visit.origin, 'https://example.test');
  assert.deepEqual(
    visit.requests.map(({ order }) => order),
    [3, 5]
  );
});

test('requires a known origin when successful document evidence is missing or ambiguous', () => {
  const css = entry('https://example.test/guide/header.css', 'stylesheet');
  const inferredWithoutDocument = har([css, entry('https://other-origin.test/guide/maybe.html')]);
  const ambiguous = har([
    entry('https://example.test/guide/first', 'document'),
    entry('https://other-origin.test/guide/second', 'document'),
  ]);
  assert.throws(
    () => parseVisit(inferredWithoutDocument, inferSettings),
    /Enter the exact site address/
  );
  assert.throws(() => parseVisit(ambiguous, inferSettings), /more than one site/);
  assert.equal(parseVisit(ambiguous, settings).requests.length, 1);
  assert.equal(parseVisit(har([css]), settings).requests.length, 1);
});

test('keeps separate uses of a pathname while deduping repeated uses by type', () => {
  const url = 'https://example.test/guide/file.svg';
  const visit = parseVisit(
    har([entry(url, 'document'), entry(url + '?cache=bust', 'image'), entry(url, 'image')]),
    settings
  );

  assert.deepEqual(
    visit.requests.map(({ type, order }) => ({ type, order })),
    [
      { type: 'document', order: 1 },
      { type: 'image', order: 2 },
    ]
  );
  assert.equal(visit.skipped, 1);
});

test('produces no credentials, request metadata, literal IP or external URLs', () => {
  const withSecrets = entry(
    'https://example.test/guide/ok.html?TOP-SECRET-QUERY#TOP-SECRET-FRAGMENT',
    'document'
  );
  withSecrets.request.cookies = [{ value: 'TOP-SECRET-COOKIE' }];
  withSecrets.request.headers = [{ name: 'Authorization', value: 'TOP-SECRET-HEADER' }];
  withSecrets.request.postData = { text: 'TOP-SECRET-BODY', fileName: 'TOP-SECRET-FILE' };
  withSecrets.serverIPAddress = '203.0.113.200';
  withSecrets.response.content.text = 'TOP-SECRET-CONTENT';

  const visit = parseVisit(
    har([
      withSecrets,
      entry('https://user:password@example.test/guide/no.html', 'document'),
      entry('https://@example.test/guide/no-data.html', 'document'),
      entry('https://private-external.test/guide/other.css', 'stylesheet'),
      entry('https://203.0.113.200/guide/ip.html', 'document'),
      entry('https://[2001:db8::1]/guide/ipv6.html', 'document'),
      entry('blob:https://example.test/guide/doc.html', 'document'),
      entry('file:///guide/private.html', 'document'),
      entry('https://example.test/guide/203.0.113.200/photo.png', 'image'),
      entry('https://example.test/guide/%5B2001:db8::1%5D/photo.svg', 'image'),
      entry('https://example.test/guide/redirect/https://private-external.test/path', 'document'),
      entry('https://example.test/guide/private/files', 'document'),
    ]),
    settings
  );
  assert.equal(visit.requests.length, 1);
  assert.equal(visit.skipped, 11);
  assert.equal(visit.requests[0].pathname, '/guide/ok.html');
  assert.doesNotMatch(
    JSON.stringify(visit),
    /TOP-SECRET|203\.0\.113\.200|2001:db8|private-external|password/
  );
  assert.throws(
    () => parseVisit(har([]), { ...settings, url: 'https://203.0.113.200/guide/' }),
    (error) => error instanceof Error && !error.message.includes('203.0.113.200')
  );
});

test('ignores unsafe and ambiguous path encodings and preserves valid UTF-8 paths', () => {
  const input = har([
    entry('https://example.test/guide/one%2Ftwo.js', 'script'),
    entry('https://example.test/guide/one%252ftwo.js', 'script'),
    entry('https://example.test/guide/one%5ctwo.js', 'script'),
    entry('https://example.test/guide/one%00two.js', 'script'),
    entry('https://example.test/guide/one%c0%aftwo.js', 'script'),
    entry('https://example.test//guide/slashed.png', 'image'),
    entry('https://example.test/guide/%E6%97%A5%E6%9C%AC.png?ignored=%2f', 'image'),
  ]);
  const visit = parseVisit(input, settings);
  assert.deepEqual(visit.requests, [
    { pathname: '/guide/%E6%97%A5%E6%9C%AC.png', type: 'image', order: 7 },
  ]);
  assert.equal(visit.skipped, 6);
});

test('gives generic shape and syntax errors without echoing JSON or filename fields', () => {
  assert.throws(
    () => parseVisit('{"TOP-SECRET-FILE":', settings),
    (error) =>
      error instanceof Error &&
      /could not be read as JSON/.test(error.message) &&
      !error.message.includes('TOP-SECRET')
  );
  assert.throws(
    () => parseVisit('{"filename":"TOP-SECRET-FILE","log":{"entries":{}}}', settings),
    (error) =>
      error instanceof Error &&
      /missing its HAR network entries/.test(error.message) &&
      !error.message.includes('TOP-SECRET')
  );
  const empty = parseVisit(har([]), settings);
  assert.equal(empty.skipped, 0);
  assert.match(empty.notes[0], /No successful page or static resource/);
});

test('enforces UTF-8 size, entry and unique request budgets', () => {
  assert.throws(() => parseVisit('é'.repeat(16 * 1024 * 1024 + 1), settings), /32 MiB/);
  assert.throws(() => parseVisit(har(new Array(20_001).fill(null)), settings), /20,000 entries/);
  const many = har(
    Array.from({ length: 2_001 }, (_, index) =>
      entry('https://example.test/guide/' + index + '.js', 'script')
    )
  );
  const visit = parseVisit(many, settings);
  assert.equal(visit.requests.length, 2_000);
  assert.equal(visit.requests.at(-1).order, 2_000);
  assert.equal(visit.skipped, 1);
  assert.match(visit.notes[0], /exceeded the 2,000-request comparison limit/);
});

test('matches a percent-encoded deployment prefix without rewriting the captured URL paths', () => {
  const unicode = { ...settings, url: 'https://example.test/caf%C3%A9/' };
  const visit = parseVisit(
    har([
      entry('https://example.test/caf%c3%a9/index.html', 'document'),
      entry('https://example.test/caf%C3%A9z/elsewhere.js', 'script'),
      entry('https://example.test/caf%C3%A9/%2e/normalized.js', 'script'),
      entry('https://example.test/caf%C3%A9/sub//bad.css', 'stylesheet'),
    ]),
    unicode
  );
  assert.deepEqual(visit.requests, [
    { pathname: '/caf%c3%a9/index.html', type: 'document', order: 1 },
  ]);
  assert.equal(visit.skipped, 3);
});
