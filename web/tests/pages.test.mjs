import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouter } from '../src/pages.ts';

function setup(redirects, entries = [], config = {}) {
  const files = new Map(entries.map((path) => [path, { path, size: 0 }]));
  if (redirects !== undefined) {
    files.set('_redirects', { path: '_redirects', size: redirects.length, text: redirects });
  }
  const settings = {
    url: 'https://example.test/',
    clean: false,
    cloudflare: true,
    knownOrigin: true,
    ...config,
  };
  const prefix = new URL(settings.url).pathname;
  const site = { name: 'fixture', notes: [], files };
  const resolve = (pathname) => {
    if (!pathname.startsWith(prefix)) return;
    const path = decodeURIComponent(pathname.slice(prefix.length));
    if (files.has(path)) return path;
    if (path.endsWith('/') && files.has(path + 'index.html')) return path + 'index.html';
    if (!path && files.has('index.html')) return 'index.html';
  };
  return createRouter(site, settings, resolve);
}

test("static hosting uses the caller's lookup and ignores all Pages configuration", () => {
  const router = setup('/source.html /next.html', ['source.html', 'next.html'], {
    cloudflare: false,
  });
  assert.deepEqual(router.notes, []);
  assert.deepEqual(router.route('/source.html', 'part'), {
    pathname: '/source.html',
    hash: 'part',
    target: 'source.html',
  });
});

test('ordered redirects take precedence over assets and retain physical line locations', () => {
  const rules =
    '\uFEFF# Rules\r\n\r\n/blog/* /archive/:splat 301\r\n/blog/new.html /latest.html 308';
  const router = setup(rules, ['blog/new.html', 'latest.html', 'archive/new.html']);
  const result = router.route('/blog/new.html');
  assert.equal(result.target, 'archive/new.html');
  assert.equal(result.pathname, '/archive/new.html');
  assert.equal(result.via, '_redirects:3 (301)');
});

test('an earlier exact rule wins and chains into a named placeholder redirect', () => {
  const router = setup(
    [
      '/old /articles/caf%C3%A9?from=old 301',
      '/old* /bad 302',
      '/articles/:name /archive/:name.html?tracking=1',
    ].join('\n'),
    ['archive/café.html']
  );

  const result = router.route('/old', 'section 1');
  assert.equal(result.target, 'archive/café.html');
  assert.equal(result.pathname, '/archive/caf%C3%A9.html');
  assert.equal(result.hash, 'section 1');
  assert.equal(result.via, '_redirects:1 (301) → _redirects:3 (302)');
});

test('supports a middle splat with a suffix and substituting named segments', () => {
  const router = setup('/old-:era/*/view.json /data/:era/:splat.json 307', ['data/2025/a/b.json']);
  const result = router.route('/old-2025/a/b/view.json');
  assert.equal(result.target, 'data/2025/a/b.json');
  assert.equal(result.pathname, '/data/2025/a/b.json');
});

test('matches ordinary regex punctuation literally and accepts an empty splat after its delimiter', () => {
  const router = setup('/folder+/* /contents/:splat 302', ['contents/index.html']);
  assert.equal(router.route('/folder/').target, undefined);
  assert.equal(router.route('/folder+').target, undefined);
  assert.equal(router.route('/folder+/').target, 'contents/index.html');
});

test('redirects replace, decode or explicitly clear the browser fragment', () => {
  const router = setup('/old /new#caf%C3%A9\n/cleared /new#', ['new']);
  assert.equal(router.route('/old', 'incoming').hash, 'café');
  assert.equal(router.route('/cleared', 'incoming').hash, '');
});

test('a rewrite resolves one destination while retaining the URL and browser fragment', () => {
  const router = setup('/a /b 200\n/b /c 200', ['b', 'c']);
  const result = router.route('/a', 'part');
  assert.equal(result.target, 'b');
  assert.equal(result.pathname, '/a');
  assert.equal(result.hash, 'part');
  assert.equal(result.via, '_redirects:1 (200)');
  assert.equal(router.route('/b').target, 'c');
});

test('a rewrite reached by a redirect retains the redirected URL', () => {
  const router = setup('/a /b#next 308\n/b /c.html 200', ['c.html']);
  const result = router.route('/a', 'initial');
  assert.equal(result.target, 'c.html');
  assert.equal(result.pathname, '/b');
  assert.equal(result.hash, 'next');
  assert.equal(result.via, '_redirects:1 (308) → _redirects:2 (200)');
});

test('external redirects return an address while external rewrites require review', () => {
  const router = setup(
    '/go/:id https://example.org/posts/:id?source=old 302\n/alias https://example.org/ 200'
  );
  const result = router.route('/go/42', 'part 1');
  assert.equal(result.external, 'https://example.org/posts/42?source=old#part%201');
  assert.equal(result.hash, 'part 1');
  assert.equal(result.target, undefined);
  assert.match(router.route('/alias').review, /_redirects:2/);
});

test('absolute redirects only follow the local build with a known matching origin', () => {
  const rules = '/go https://example.test/new.html 301';
  assert.equal(setup(rules, ['new.html']).route('/go').target, 'new.html');
  const result = setup(rules, ['new.html'], { knownOrigin: false }).route('/go');
  assert.equal(result.external, 'https://example.test/new.html');
  assert.equal(result.target, undefined);
});

test('matches the full request path under a URL prefix', () => {
  const router = setup(
    '/manual/old /manual/chapter.html 301\n/manual/exit /elsewhere 302',
    ['chapter.html'],
    {
      url: 'https://example.test/manual/',
    }
  );
  assert.equal(router.route('/manual/old').target, 'chapter.html');
  assert.equal(router.route('/old').target, undefined);
  const result = router.route('/manual/exit');
  assert.equal(result.pathname, '/elsewhere');
  assert.match(result.review, /URL prefix/);
});

test('loops and excessive redirects are reported with the traversed source locations', () => {
  const loop = setup('/a /b 301\n/b /a 307').route('/a');
  assert.equal(loop.problem, 'Redirect loop');
  assert.match(loop.review, /revisits/);
  assert.equal(loop.via, '_redirects:1 (301) → _redirects:2 (307)');

  const rules = Array.from({ length: 13 }, (_, index) => `/${index} /${index + 1} 302`).join('\n');
  assert.match(setup(rules).route('/0').review, /exceeds 12/);
});

test('unsupported matching conditions, statuses and captures produce review', () => {
  const router = setup(
    '/only /preview 302 Cookie=preview\n/removed /404.html 404\n/oops /:missing 301\nexample.org/* /elsewhere 301'
  );
  assert.match(router.notes[0], /_redirects:1/);
  assert.match(router.notes[1], /_redirects:2/);
  assert.match(router.notes[2], /_redirects:4/);
  assert.match(router.route('/only').review, /_redirects:1/);
  assert.match(router.route('/removed').review, /_redirects:2/);
  assert.match(router.route('/oops').review, /_redirects:3/);
  assert.equal(router.route('/unrelated').review, undefined);
});

test('missing navigation may use the app shell while missing assets still have no target', () => {
  const router = setup(undefined, ['index.html', 'assets/404.html', 'docs/intro.html']);
  const missing = router.route('/account/settings');
  assert.match(missing.review, /client-side router/);
  assert.equal(missing.target, undefined);
  assert.equal(router.route('/scripts/missing.js').review, undefined);
  assert.equal(router.route('/scripts/missing.js').target, undefined);
  assert.equal(router.route('/assets/missing').review, undefined);
  assert.equal(router.route('/docs/intro.html').target, 'docs/intro.html');
  assert.equal(setup(undefined, ['index.html', '404.html']).route('/unmatched').review, undefined);
});

test('a Pages configuration file is not a served static asset', () => {
  const router = setup('# only a comment');
  assert.equal(router.route('/_redirects').target, undefined);
});

test('file limits are surfaced instead of assuming a partial ruleset', () => {
  const rules = Array.from({ length: 101 }, (_, index) => `/route-${index}/* /another/:splat`).join(
    '\n'
  );
  const router = setup(rules, ['index.html']);
  assert.match(router.notes[0], /_redirects:101/);
  assert.match(router.route('/').review, /rule limit/);
});

test('root-relative templates cannot turn into external URLs after interpolation', () => {
  const result = setup('/* /:splat 302').route('//outside.test/file');
  assert.equal(result.external, undefined);
  assert.match(result.review, /_redirects:1/);
});

test('a compound pattern under review leaves unrelated routes available', () => {
  const router = setup('/product/:type-:name /catalog 302', ['assets/logo.png']);
  assert.match(router.route('/product/team-new').review, /manual verification/);
  assert.equal(router.route('/assets/logo.png').target, 'assets/logo.png');
});
