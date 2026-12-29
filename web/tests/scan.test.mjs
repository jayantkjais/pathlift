import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolvePath, scan } from '../src/scan.ts';

const settings = {
  url: 'https://pathlift.invalid/school/',
  clean: false,
  cloudflare: false,
  knownOrigin: false,
};

function site(tree) {
  const files = new Map();
  for (const [path, item] of Object.entries(tree)) {
    if (typeof item === 'string') {
      files.set(path, { path, size: item.length, text: item });
    } else {
      files.set(path, { path, size: 0, ...item });
    }
  }
  return { name: 'school', files, notes: [] };
}

function problems(result) {
  return result.refs.filter((ref) => ref.reason);
}

test('checks files, relative paths, directory indexes, queries, IDs and legacy named anchors', () => {
  const result = scan(
    site({
      'index.html':
        '<a href="tour/?lang=en#st%C3%A9p">Visit</a><img src="/school/images/map.svg?v=1">',
      'tour/index.html':
        '<h1 id="st&eacute;p">Step</h1><a href="../">Back</a><a name="old"></a><a href="#old">',
      'images/map.svg': {},
    }),
    settings
  );
  assert.deepEqual(problems(result), []);
  assert.deepEqual(
    result.refs.map((ref) => [ref.pathname, ref.hash, ref.target]),
    [
      ['/school/tour/', 'stép', 'tour/index.html'],
      ['/school/images/map.svg', '', 'images/map.svg'],
      ['/school/', '', 'index.html'],
      ['/school/tour/index.html', 'old', 'tour/index.html'],
    ]
  );
});

test('extracts HTML assets, srcset candidates, source locations and page metadata', () => {
  const result = scan(
    site({
      'index.html':
        '<!doctype html>\r\n<html lang="en">\r\n' +
        '<title>Map &amp; guide</title>\r' +
        '<meta property="og:site_name" content="  City Map "><meta name="robots" content="follow, noindex">\n' +
        '<link rel="canonical" href="/school/">\n' +
        '<link rel="  preconnect  " href="/not-a-resource">\n' +
        '<h1>Map <em>and</em> guide<script>hidden</script></h1>\n' +
        '<video poster="cover.png"><track src="captions.vtt"></video>\n' +
        '<source srcset="data:image/png;base64,AAAA 1x, images/map,a.png 2x, /outside.png 3x">\n' +
        '<link rel="preload" as="image" imagesrcset="images/map,a.png 300w, wide.png 600w">\n' +
        '<object data="book.pdf"></object><area href="#missing">\n' +
        '<img srcset="bad.png no-descriptor"> <iframe src="ignored.html" srcdoc="look"></iframe>\n' +
        '<template id="present"><img src="inert.png"><i id="inert"></i></template><textarea><img src="no.png"></textarea>',
      'images/map,a.png': {},
      'cover.png': {},
      'captions.vtt': {},
      'book.pdf': {},
    }),
    settings
  );
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.pages.get('index.html'), {
    anchors: new Set(['present']),
    title: 'Map & guide',
    lang: 'en',
    heading: 'Map and guide',
    noindex: true,
    siteName: 'City Map',
    canonical: '/school/',
  });
  assert.deepEqual(
    problems(result).map(({ line, attr, raw, reason }) => [line, attr, raw, reason]),
    [
      [9, 'source[srcset]', '/outside.png', 'Outside deployment path'],
      [10, 'link[imagesrcset]', 'wide.png', 'File not found'],
      [11, 'area[href]', '#missing', 'Anchor not found'],
    ]
  );
  assert.ok(result.refs.some((ref) => ref.attr === 'track[src]' && ref.target === 'captions.vtt'));
  assert.ok(result.refs.some((ref) => ref.attr === 'video[poster]' && ref.target === 'cover.png'));
  assert.ok(result.refs.some((ref) => ref.attr === 'object[data]' && ref.target === 'book.pdf'));
});

test('processes a long comma run within one srcset URL without backtracking', () => {
  const data = 'data:image/png,' + ','.repeat(250000) + 'AA,';
  const build = site({
    'index.html': '<img srcset="' + data + ' available.png 2x">',
    'available.png': {},
  });
  const result = scan(build, settings);
  assert.equal(result.skipped, 1);
  assert.deepEqual(
    result.refs.map(({ raw, target }) => [raw, target]),
    [['available.png', 'available.png']]
  );
});

test('uses first base href for links before and after it and reports a malformed base once', () => {
  const build = site({
    'index.html':
      '<a href="#intro"><base target="_self"><base href="catalog/"><base href="wrong/"><script src="app.js"></script>',
    'catalog/index.html': '<p id="intro">Hello</p>',
    'catalog/app.js': {},
  });
  let result = scan(build, settings);
  assert.deepEqual(problems(result), []);
  assert.deepEqual(
    result.refs.map((ref) => ref.target),
    ['catalog/index.html', 'catalog/app.js']
  );

  for (const badBase of [
    'https://[oops',
    '/school/%2e%2E/',
    'data:text/html,ignored',
    '/wrong%xx',
  ]) {
    build.files.get('index.html').text =
      '\n<base href="' + badBase + '"><img src="one"><img src="two">';
    result = scan(build, settings);
    assert.deepEqual(
      result.refs.map((ref) => [ref.line, ref.reason]),
      [[2, 'Invalid base URL']]
    );
  }

  build.files.get('index.html').text =
    '<base href=""><base href="catalog/"><script src="app.js"></script>';
  assert.equal(problems(scan(build, settings))[0].pathname, '/school/app.js');
});

test('does not treat different origins, protocols or ports as local links', () => {
  const html =
    '<base href="https://cdn.example.test/assets/">' +
    '<img src="file.png"><img src="/images/elsewhere.png">' +
    '<a href="https://pathlift.invalid:443/school/known.html"></a>' +
    '<a href="https://pathlift.invalid:8443/school/no.html"></a>' +
    '<a href="//pathlift.invalid/school/missing.html"></a>' +
    '<a href="mailto:hello@example.test"></a><script src="data:text/plain,Hello"></script>';
  const build = site({ 'index.html': html, 'known.html': '<p>Here' });
  const unknown = scan(build, settings);
  assert.deepEqual(unknown.refs, []);
  assert.equal(unknown.skipped, 7);
  const known = scan(build, { ...settings, knownOrigin: true });
  assert.equal(known.skipped, 5);
  assert.deepEqual(
    known.refs.map((ref) => [ref.pathname, ref.target]),
    [
      ['/school/known.html', 'known.html'],
      ['/school/missing.html', undefined],
    ]
  );
});

test('matches clean URL aliases, decoded filenames, exact files, and case safely', () => {
  const files = site({
    'index.html': '',
    'tour/index.html': '',
    'tour.html': '',
    'about.html': '',
    '校 鞋/plan#1.html': '',
    'custom%2Ffile': {},
    'guide.txt': {},
    'guide.txt/index.html': '',
  }).files;
  for (const [pathname, expected] of [
    ['/school', 'index.html'],
    ['/school/', 'index.html'],
    ['/school/tour', 'tour/index.html'],
    ['/school/tour/', 'tour/index.html'],
    ['/school/%E6%A0%A1%20%E9%9E%8B/plan%231.html', '校 鞋/plan#1.html'],
    ['/school/custom%252Ffile', 'custom%2Ffile'],
    ['/school/guide.txt', 'guide.txt'],
    ['/school/about', 'about.html'],
    ['/school/About', undefined],
    ['/school/about/', undefined],
    ['/school-old/', undefined],
    ['/school/%2Etour%2E%2E/', undefined],
    ['/school/%2e%2e/tour', undefined],
    ['/school/../tour', undefined],
    ['/school/tour%2Findex.html', undefined],
    ['/school/tour?query=x', undefined],
    ['/school/tour/#intro', undefined],
    ['//other/school/tour', undefined],
  ]) {
    assert.equal(resolvePath(files, pathname, { ...settings, clean: true }), expected, pathname);
  }
  assert.equal(resolvePath(files, '/school/about', settings), undefined);
});

test('leaves malformed and unsupported references unroutable and preserves missing valid paths', () => {
  const result = scan(
    site({
      'index.html':
        '<a href="%zz">bad</a>\n<a href="%2e%2e/a">escape</a>\n' +
        '<a href="folder%2fa">encoded delimiter</a>\n<a href="a.html#bad%E0">bad anchor</a>\n' +
        '<a href="folder//a">empty segment</a>\n<a href="/school/no%20file.html?x=1#foo">missing</a>',
      'a.html': '',
      'folder/a': {},
    }),
    settings
  );
  assert.deepEqual(
    problems(result).map(({ line, reason, pathname, hash }) => [line, reason, pathname, hash]),
    [
      [1, 'Invalid URL', '', ''],
      [2, 'Unsupported path', '', ''],
      [3, 'Unsupported path', '', ''],
      [4, 'Invalid URL', '', ''],
      [5, 'Unsupported path', '', ''],
      [6, 'File not found', '/school/no%20file.html', 'foo'],
    ]
  );
});

test('suggests only resolvable fixes and keeps search parameters and verified fragments', () => {
  const build = site({
    'index.html':
      '<a href="PLAN.html?lang=en#cost"></a>' +
      '<a href="PLAN.html#missing"></a>' +
      '<a href="plan.html#COST"></a>' +
      '<a href="/trail%20map.svg?x=1&amp;y=2"></a>' +
      '<a href="/trail%20map.svg#unused"></a>' +
      '<a href="/SCHOOL/plan.html#cost"></a>' +
      '<a href="BETA.HTML"></a>' +
      '<a href="broken.html#foo"></a>' +
      '<a href="BAD.html"></a>' +
      '<a href="plan.html#CoSt:~:text=Plan"></a>',
    'plan.html': '<p id="cost">Plan</p>',
    'trail map.svg': {},
    'Beta.html': '',
    'beta.html': '',
    'broken.html': '<p id="Foo"></p><p id="FOO"></p>',
    'bad.html': { readError: 'Invalid UTF-8' },
  });
  const result = scan(build, settings);
  const issues = problems(result).filter((ref) => ref.source === 'index.html');
  assert.deepEqual(
    issues.map((item) => item.fix),
    [
      '/school/plan.html?lang=en#cost',
      undefined,
      '/school/plan.html#cost',
      '/school/trail%20map.svg?x=1&y=2',
      undefined,
      '/school/plan.html#cost',
      undefined,
      undefined,
      undefined,
      '/school/plan.html#cost:~:text=Plan',
    ]
  );
  const fixedLinks = issues
    .filter((item) => item.fix)
    .map((item) => '<a href="' + item.fix.replaceAll('&', '&amp;') + '"></a>')
    .join('');
  build.files.get('index.html').text = fixedLinks;
  assert.deepEqual(
    problems(scan(build, settings)).map((ref) => ref.reason),
    ['Unreadable HTML']
  );
});

test('checks SVG fragment uses and the active href on an SVG image', () => {
  const result = scan(
    site({
      'index.html':
        '<svg><defs><symbol id="marker"></symbol></defs>' +
        '<use href="#marker" xlink:href="ignored.svg#tag"></use><use xlink:href="#absent"></use>' +
        '<image href="preview.svg" xlink:href="ignored.svg"></image></svg>',
      'preview.svg': {},
    }),
    settings
  );
  assert.deepEqual(
    result.refs.map(({ attr, target, reason }) => [attr, target, reason]),
    [
      ['use[href]', 'index.html', undefined],
      ['use[xlink:href]', 'index.html', 'Anchor not found'],
      ['image[href]', 'preview.svg', undefined],
    ]
  );
});

test('a verified replacement stays local if the first HTML base is external', () => {
  const result = scan(
    site({
      'index.html':
        '<base href="https://cdn.example.test/"><a href="https://pathlift.invalid/plan.html#cost"></a>',
      'plan.html': '<p id="cost">Plan</p>',
    }),
    { ...settings, knownOrigin: true }
  );
  assert.equal(result.refs[0].fix, 'https://pathlift.invalid/school/plan.html#cost');
});

test('accepts top and text fragments while checking an explicit HTML element anchor', () => {
  const result = scan(
    site({
      'index.html':
        '<a href="#top">Top</a><a href="#:~:text=Intro">Text</a>' +
        '<a href="#absent:~:text=Intro">Anchor</a><a href="#occurrence%3A~%3Amatches">Literal</a>' +
        '<p id="occurrence:~:matches">Literal</p><a href="file.pdf#page=2">PDF</a>',
      'file.pdf': {},
    }),
    settings
  );
  assert.deepEqual(
    problems(result).map((ref) => ref.raw),
    ['#absent:~:text=Intro']
  );
});

test('checks CSS files, style elements and attributes, CSS escapes, without matching comments or strings', () => {
  const build = site({
    'index.html':
      '<style>\n@import "lib.css";\n.card {background: url("missing.jpg")}\n' +
      '.icon {filter: url(#icon)}</style>\n' +
      '<h1 style="background-image:url(inline.png)">Title</h1>',
    'lib.css': '',
    'css/theme.css':
      '/* url(ignored.css) */\n@import "extra.css" layer(base);\n' +
      '@namespace x url(ignored.xml);\n' +
      '.a{content:"url(fake)";background:url(../images/my\\20 icon.svg);}\n' +
      '.b{background:url(data:image/png;base64,AA);src:URL("../fonts/none.woff2")}\n' +
      '.c{background:url("not a valid string\n")}\n',
    'css/extra.css': '',
    'images/my icon.svg': {},
  });
  const result = scan(build, settings);
  assert.deepEqual(
    problems(result).map((ref) => [ref.source, ref.line, ref.pathname]),
    [
      ['index.html', 3, '/school/missing.jpg'],
      ['index.html', 5, '/school/inline.png'],
      ['css/theme.css', 5, '/school/fonts/none.woff2'],
    ]
  );
  assert.deepEqual(
    result.refs.filter((ref) => ref.target).map((ref) => ref.target),
    ['lib.css', 'css/extra.css', 'images/my icon.svg']
  );
  assert.equal(result.skipped, 2);
});

test('scans malformed markup without constructing a DOM and stops at explicit workload limits', () => {
  const tolerant = scan(
    site({
      'index.html': '<p>hello<br><a href="help.html">help<script><img src="fake.html"></script>',
      'help.html': '<p>Help',
    }),
    settings
  );
  assert.deepEqual(
    tolerant.refs.map((ref) => ref.target),
    ['help.html']
  );
  assert.throws(
    () => scan(site({ 'index.html': '<div>'.repeat(257) }), settings),
    /nested too deeply/
  );
  assert.throws(
    () => scan(site({ 'index.html': ' '.repeat(8 * 1024 * 1024 + 1) }), settings),
    /too large/
  );
  assert.throws(
    () => scan(site({ 'index.html': '<a href="' + 'x'.repeat(17000) + '"></a>' }), settings),
    /too long/
  );
});

test('reports referenced assets known to be unreadable', () => {
  const result = scan(
    site({
      'index.html': '<img src="broken.png"><a href="broken.html"></a>',
      'broken.png': { readError: 'The ZIP checksum failed.' },
      'broken.html': { readError: 'The file is not valid UTF-8.' },
    }),
    settings
  );
  assert.deepEqual(
    problems(result).map(({ reason, source, target }) => [reason, source, target]),
    [
      ['Unreadable file', 'index.html', 'broken.png'],
      ['Unreadable HTML', 'broken.html', undefined],
    ]
  );
});

test('bounds URL expansion for repeated short links against a long base URL', () => {
  const repeatedLinks = '<a href="?v=1">Link</a>'.repeat(6000);
  const build = site({ 'index.html': '<base href="' + 'a'.repeat(10000) + '/">' + repeatedLinks });
  assert.throws(() => scan(build, settings), /resolved URLs are too large/);
});

test('finds the CLI handbook fixture regressions and clears them after applying suggested edits', async () => {
  const index = await readFile(
    new URL('../../examples/handbook/index.html', import.meta.url),
    'utf8'
  );
  const guide = await readFile(
    new URL('../../examples/handbook/guide.html', import.meta.url),
    'utf8'
  );
  const build = site({ 'index.html': index, 'guide.html': guide, 'images/trail.svg': {} });
  const config = { ...settings, url: 'https://pathlift.invalid/handbook/' };
  const issues = problems(scan(build, config));
  assert.deepEqual(
    issues.map(({ line, reason, fix }) => [line, reason, fix]),
    [
      [6, 'Filename case', '/handbook/guide.html#packing'],
      [7, 'Outside deployment path', '/handbook/images/trail.svg'],
      [8, 'Anchor not found', '/handbook/guide.html#safety'],
    ]
  );
  const corrected = issues.reduce((content, issue) => content.replace(issue.raw, issue.fix), index);
  build.files.get('index.html').text = corrected;
  assert.deepEqual(problems(scan(build, config)), []);
});
