import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BlobWriter,
  TextReader,
  Uint8ArrayReader,
  ZipWriter,
} from '@zip.js/zip.js/lib/zip-core-native.js';
import { readFolder, readSelected, readZip, zipFiles } from '../src/files.ts';

function picked(path, body) {
  const file = new File([body], path.split('/').at(-1));
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

async function archive(entries) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false, dataDescriptor: false });
  for (const [path, body, options] of entries) {
    const reader =
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? new TextReader(body)
          : new Uint8ArrayReader(body);
    await writer.add(path, reader, options);
  }
  return new File([await writer.close()], 'site.zip');
}

function findMarker(bytes, marker) {
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset <= bytes.byteLength - 4; offset++) {
    if (view.getUint32(offset, true) === marker) return offset;
  }
  assert.fail('Missing ZIP section');
}

test('folder root comes from webkitRelativePath and preserves nested routes', async () => {
  const updates = [];
  const site = await readFolder(
    [
      picked('build/about/index.html', '<h1>About</h1>'),
      picked('build/.well-known/asset.txt', 'token'),
      picked('build/ABOUT.CSS', 'body {}'),
      picked('build/_headers', '/*'),
      picked('build/_redirects', '/a /b'),
      picked('build/_routes.json', '{}'),
      picked('build/code.js', 'export {};'),
      picked('build/chunk.MJS', "export const name = 'café';"),
      picked('build/code.js.map', '{}'),
    ],
    (done, total) => updates.push([done, total])
  );
  assert.equal(site.name, 'build');
  assert.equal(site.files.get('about/index.html').text, '<h1>About</h1>');
  assert.equal(site.files.get('ABOUT.CSS').text, 'body {}');
  assert.equal(site.files.get('_headers').text, '/*');
  assert.equal(site.files.get('_redirects').text, '/a /b');
  assert.equal(site.files.get('_routes.json').text, '{}');
  assert.equal(site.files.get('code.js').text, 'export {};');
  assert.equal(site.files.get('chunk.MJS').text, "export const name = 'café';");
  assert.equal(site.files.get('code.js.map').text, undefined);
  assert.match(site.files.get('.well-known/asset.txt').digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(updates[0], [0, 9]);
  assert.deepEqual(updates.at(-1), [9, 9]);
});

test('folder intake never reads recognized private or packaging entries', async () => {
  let reads = 0;
  const skipped = [
    'pages/.env.local',
    'pages/.envrc',
    'pages/secrets/config.css',
    'pages/.aws/index.html',
    'pages/asset.key',
    'pages/.npmrc',
    'pages/deep/.env.production.mjs',
    'pages/._index.html',
    'pages/Thumbs.db',
    'pages/__MACOSX/index.html',
  ].map((path) => picked(path, 'ignored'));
  for (const file of skipped) {
    file.arrayBuffer = async () => {
      reads++;
      throw new Error('unexpected read');
    };
  }
  const site = await readFolder([...skipped, picked('pages/index.html', 'homepage')]);
  assert.deepEqual([...site.files.keys()], ['index.html']);
  assert.equal(reads, 0);
  assert.match(site.notes.join(' '), /7 private.*3 packaging|3 packaging.*7 private/);
});

test('plain File input, invalid UTF-8 and unreadable content', async () => {
  const denied = new File(['blocked'], 'blocked.css');
  denied.arrayBuffer = async () => {
    throw new Error('unexpected system detail');
  };
  const site = await readFolder([
    new File(['plain'], 'index.HTM'),
    new File([new Uint8Array([0xff])], 'legacy.html'),
    denied,
  ]);
  assert.equal(site.files.get('index.HTM').text, 'plain');
  assert.equal(site.files.get('legacy.html').text, undefined);
  assert.match(site.files.get('legacy.html').readError, /UTF-8/);
  assert.match(site.files.get('legacy.html').digest, /^[a-f0-9]{64}$/);
  assert.match(site.files.get('blocked.css').readError, /could not be read/);
  assert.match(site.notes.join(' '), /fingerprints.*1 file/i);
});

test('folder intake rejects unsafe paths, duplicate files and file-directory collisions', async () => {
  const index = picked('site/index.html', 'home');
  for (const path of [
    'site/../outside.html',
    '/site/index.html',
    'C:/site/index.html',
    'site/sub\\index.html',
    'site/odd\u202e.css',
    'site/odd\u0000.css',
    'site/very//nested.css',
  ]) {
    await assert.rejects(readFolder([index, picked(path, '')]), /unsafe/i);
  }
  await assert.rejects(readFolder([index, picked('site/index.html', '')]), /duplicate/i);
  await assert.rejects(readFolder([index, picked('site/index.html/a', '')]), /file and a folder/i);
});

test('source selections without HTML suggest building the project', async () => {
  await assert.rejects(
    readFolder([picked('project/src/main.ts', 'export {};')]),
    /build your site.*output folder/i
  );
  const zip = await archive([
    ['project/package.json', '{}'],
    ['project/src/page.ts', ''],
  ]);
  await assert.rejects(readZip(zip), /build your site.*output folder/i);
});

test('a nested build has a clear root warning and links still use the selected root', async () => {
  const zip = await archive([
    ['source/package.json', '{}'],
    ['source/index.html', '<h1>Development shell</h1>'],
    ['source/dist/index.html', '<h1>Built page</h1>'],
  ]);
  const site = await readZip(zip);
  assert.equal(site.files.get('dist/index.html').text, '<h1>Built page</h1>');
  assert.match(site.notes.join(' '), /dist\/index\.html.*select it directly/i);
});

test('a ZIP with a source wrapper still mentions its nested build when the source has no index', async () => {
  const zip = await archive([
    ['project/package.json', '{}'],
    ['project/dist/index.html', '<h1>Built page</h1>'],
  ]);
  const site = await readZip(zip);
  assert.equal(site.files.get('project/dist/index.html').text, '<h1>Built page</h1>');
  assert.match(site.notes.join(' '), /project\/dist\/index\.html.*select it directly/i);
});

test('ZIP reads Deflate entries with a streaming data descriptor', async () => {
  const text = '<h1>Home</h1>\n'.repeat(1024);
  const zip = await archive([['./index.html', text, { level: 6, dataDescriptor: true }]]);
  const site = await readZip(zip);
  assert.equal(site.files.get('index.html').text, text);
});

test('ZIP strips an enclosing folder with an index and ignores non-public data', async () => {
  const zip = await archive([
    ['__MACOSX/._build', 'junk'],
    ['build/', undefined, { directory: true }],
    ['build/index.html', '<h1>Home</h1>'],
    ['build/assets/logo.bin', new Uint8Array([1, 2, 3])],
    ['build/.env', 'SECRET=test'],
    ['build/link.html', '/private/index.html', { unixMode: 0o120777 }],
    ['build/_redirects', '/old /new'],
  ]);
  const site = await readZip(zip);
  const folder = await readFolder([
    picked('build/index.html', '<h1>Home</h1>'),
    picked('build/assets/logo.bin', new Uint8Array([1, 2, 3])),
  ]);
  assert.deepEqual([...site.files.keys()], ['index.html', 'assets/logo.bin', '_redirects']);
  assert.equal(site.files.get('index.html').text, '<h1>Home</h1>');
  assert.equal(site.files.get('assets/logo.bin').text, undefined);
  assert.equal(
    site.files.get('assets/logo.bin').digest,
    folder.files.get('assets/logo.bin').digest
  );
  assert.equal(site.files.get('_redirects').text, '/old /new');
  assert.match(site.notes.join(' '), /using build as the site root/i);
  assert.match(site.notes.join(' '), /private configuration/);
  assert.match(site.notes.join(' '), /link or special/);
});

test('ZIP preserves root paths and handles legitimate Unicode filenames and empty files', async () => {
  const zip = await archive([
    ['index.html', 'home'],
    ['guide/Crème 🪴.html', 'details'],
    ['empty.txt', ''],
  ]);
  const site = await readZip(zip);
  assert.equal(site.files.get('guide/Crème 🪴.html').text, 'details');
  assert.equal(site.files.get('empty.txt').size, 0);
  assert.match(site.files.get('empty.txt').digest, /^[a-f0-9]{64}$/);
});

test('ZIP refuses exact and normalized duplicate names', async () => {
  const zip = await archive([
    ['index.html', 'home'],
    ['other.html', 'other'],
  ]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const oldName = new TextEncoder().encode('other.html');
  const newName = new TextEncoder().encode('index.html');
  for (let offset = 0; offset <= bytes.length - oldName.length; offset++) {
    if (oldName.every((byte, index) => bytes[offset + index] === byte)) {
      bytes.set(newName, offset);
    }
  }
  await assert.rejects(readZip(new File([bytes], 'duplicate.zip')), /duplicate/i);
  const aliases = await archive([
    ['index.html', 'home'],
    ['./index.html', 'another'],
  ]);
  await assert.rejects(readZip(aliases), /duplicate/i);
});

test('ZIP refuses a traversal entry and a ZIP with no directory', async () => {
  const zip = await archive([
    ['index.html', 'home'],
    ['aa/o.html', 'page'],
  ]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const oldName = new TextEncoder().encode('aa/o.html');
  const newName = new TextEncoder().encode('../o.html');
  for (let offset = 0; offset <= bytes.length - oldName.length; offset++) {
    if (oldName.every((byte, index) => bytes[offset + index] === byte)) {
      bytes.set(newName, offset);
    }
  }
  await assert.rejects(readZip(new File([bytes], 'traversal.zip')), /unsafe/i);
  await assert.rejects(readZip(new File(['not a ZIP'], 'broken.zip')), /could not be opened/i);
});

test('ZIP verifies CRC and reports failed entry reads', async () => {
  const logo = new Uint8Array([1, 2, 3]);
  const zip = await archive([
    ['index.html', 'home', { level: 0 }],
    ['logo-1234.bin', logo],
  ]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const local = findMarker(bytes, 0x04034b50);
  const content = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  bytes[content] ^= 0x80;
  const corrupt = new File([bytes], 'corrupt.zip');
  const site = await readZip(corrupt);
  await assert.rejects(readSelected([corrupt], new Set(['index.html'])), /checksum failed/i);
  assert.deepEqual(
    await readSelected([corrupt], new Set(['logo-1234.bin'])),
    new Map([['logo-1234.bin', logo]])
  );
  assert.match(site.files.get('index.html').readError, /checksum failed/i);
  assert.equal(site.files.get('index.html').text, undefined);
  assert.equal(site.files.get('index.html').digest, undefined);
});

test('ZIP rejects excessive declared expansion before opening any entries', async () => {
  const zip = await archive([['index.html', 'home']]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const central = findMarker(bytes, 0x02014b50);
  view.setUint32(central + 24, 1024 * 1024 * 1024 + 1, true);
  await assert.rejects(readZip(new File([bytes], 'oversize.zip')), /expand beyond 1 GiB/i);
});

test('oversize text is not decoded and can still be fingerprinted', async () => {
  const huge = new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'large.css');
  const site = await readFolder([new File(['home'], 'index.html'), huge]);
  assert.equal(site.files.get('large.css').text, undefined);
  assert.match(site.files.get('large.css').readError, /text inspection limit/);
  assert.match(site.files.get('large.css').digest, /^[a-f0-9]{64}$/);
});

test('JavaScript outside the per-file text budget remains available for comparison', async () => {
  const huge = new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'bundle.js');
  const invalid = new File([new Uint8Array([0xff])], 'legacy.mjs');
  const denied = new File(['blocked'], 'blocked.js');
  denied.arrayBuffer = async () => {
    throw new Error('read failed');
  };
  const site = await readFolder([new File(['home'], 'index.html'), huge, invalid, denied]);
  for (const path of ['bundle.js', 'legacy.mjs']) {
    const file = site.files.get(path);
    assert.equal(file.text, undefined);
    assert.equal(file.readError, undefined);
    assert.match(file.digest, /^[a-f0-9]{64}$/);
  }
  assert.match(site.files.get('blocked.js').readError, /could not be read/i);
  assert.match(site.notes.join(' '), /JavaScript imports were not checked in 2 files/i);
});

test('JavaScript outside the shared text budget remains available for comparison', async () => {
  const fullTextFile = new Uint8Array(4 * 1024 * 1024);
  const html = new File([fullTextFile], 'index.html');
  const styles = Array.from({ length: 11 }, (_, i) => new File([fullTextFile], `style-${i}.css`));
  const script = new File(["import './app.mjs'"], 'entry.js');
  const site = await readFolder([html, ...styles, script]);
  const entry = site.files.get('entry.js');
  assert.equal(entry.text, undefined);
  assert.equal(entry.readError, undefined);
  assert.match(entry.digest, /^[a-f0-9]{64}$/);
  assert.match(site.notes.join(' '), /JavaScript imports were not checked in 1 file/i);
});

test('ZIP retains UTF-8 script text, fingerprints legacy bytes, and reports CRC failures', async () => {
  const zip = await archive([
    ['index.html', 'home'],
    ['app.mjs', "export const name = 'café';"],
    ['legacy.js', new Uint8Array([0xff])],
    ['broken.js', 'missing bytes', { level: 0 }],
  ]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const content = new TextEncoder().encode('missing bytes');
  const offset = bytes.findIndex(
    (byte, start) =>
      byte === content[0] && content.every((value, index) => bytes[start + index] === value)
  );
  assert.ok(offset >= 0);
  bytes[offset] ^= 0x80;
  const site = await readZip(new File([bytes], 'example.zip'));
  assert.equal(site.files.get('app.mjs').text, "export const name = 'café';");
  assert.equal(site.files.get('legacy.js').text, undefined);
  assert.equal(site.files.get('legacy.js').readError, undefined);
  assert.match(site.files.get('legacy.js').digest, /^[a-f0-9]{64}$/);
  assert.match(site.files.get('broken.js').readError, /checksum failed/i);
  assert.match(site.notes.join(' '), /JavaScript imports were not checked in 1 file/i);
});

test('restoration reads only selected folder assets and keeps site-relative paths', async () => {
  const selected = new Uint8Array([0, 128, 254, 255]);
  const target = picked('site/static/photo-abc1.webp', selected);
  const untouched = [
    picked('site/index.html', 'site'),
    picked('site/static/photo-abc2.webp', 'other'),
    picked('site/.env', 'SECRET=hidden'),
  ];
  let reads = 0;
  for (const file of untouched) {
    file.arrayBuffer = async () => {
      reads++;
      throw new Error('unexpected read');
    };
  }
  const files = [target, ...untouched];
  assert.deepEqual(
    await readSelected(files, new Set(['static/photo-abc1.webp'])),
    new Map([['static/photo-abc1.webp', selected]])
  );
  await assert.rejects(readSelected(files, new Set(['.env'])), /missing/i);
  assert.equal(reads, 0);
});

test('restoration finds ZIP asset paths after removing the same wrapper as the scan', async () => {
  const binary = new Uint8Array([1, 3, 2]);
  const path = 'assets/Crème 🪴-a828.bin';
  const zip = await archive([
    ['site/index.html', 'home'],
    ['site/' + path, binary],
    ['site/.env', 'SECRET=hidden'],
    ['site/link.html', '/private/index.html', { unixMode: 0o120777 }],
  ]);
  const site = await readZip(zip);
  assert.ok(site.files.has(path));
  assert.deepEqual(await readSelected([zip], new Set([path])), new Map([[path, binary]]));
  await assert.rejects(readSelected([zip], new Set([path, 'missing.js'])), /missing/i);
  await assert.rejects(readSelected([zip], new Set(['site/' + path])), /missing/i);
  await assert.rejects(readSelected([zip], new Set(['link.html'])), /missing/i);
  await assert.rejects(readSelected([zip], new Set(['../index.html'])), /unsafe/i);
});

test('restoration treats a ZIP inside a chosen directory as an ordinary asset', async () => {
  const contents = new Uint8Array([1, 2, 3, 4]);
  const productArchive = picked('site/product.zip', contents);
  const restored = await readSelected([productArchive], new Set(['product.zip']));
  assert.deepEqual(restored.get('product.zip'), contents);
});

test('restoration bounds the count and bytes before reading any selected file', async () => {
  let reads = 0;
  const large = [picked('site/asset.js', ''), picked('site/style.css', '')];
  for (const file of large) {
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 });
    file.arrayBuffer = async () => {
      reads++;
      throw new Error('unexpected read');
    };
  }
  await assert.rejects(
    readSelected([], new Set(Array.from({ length: 129 }, (_, i) => i + '.js'))),
    /128 files/i
  );
  await assert.rejects(readSelected(large, new Set(['asset.js', 'style.css'])), /48 MiB/i);
  assert.equal(reads, 0);
});

test('repair ZIPs round-trip public asset bytes and root redirects', async () => {
  const expected = new Map([
    ['_redirects', new TextEncoder().encode('/old /new 301\n')],
    ['assets/Crème 🪴-a828.bin', new Uint8Array([0, 128, 255])],
    ['assets/empty.bin', new Uint8Array()],
  ]);
  const zipped = await zipFiles(expected);
  assert.ok(zipped instanceof Uint8Array);
  const restored = await readSelected([new File([zipped], 'repair.ZIP')], new Set(expected.keys()));
  assert.deepEqual(restored, expected);
});

test('repair ZIPs reject unsafe paths, private entries and file-directory conflicts', async () => {
  const bytes = new Uint8Array();
  for (const path of ['/absolute.js', 'assets/../bad.js', 'C:/index.html', 'assets\\code.js']) {
    await assert.rejects(zipFiles(new Map([[path, bytes]])), /unsafe/i);
  }
  for (const path of ['assets/.env', '__MACOSX/code.js', 'assets/code.js:secret']) {
    await assert.rejects(zipFiles(new Map([[path, bytes]])), /public files/i);
  }
  await assert.rejects(
    zipFiles(
      new Map([
        ['assets', bytes],
        ['assets/code.js', bytes],
      ])
    ),
    /file and a folder/i
  );
});
