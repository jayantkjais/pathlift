import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { build } from 'esbuild-wasm';
import { configFor, defaults } from '../src/config.ts';
import { analyze } from '../src/analyze.ts';
import { review } from '../src/report.ts';
import { atCut } from '../src/boundary.ts';

const settings = { ...defaults, address: 'https://shop.example/' };
const config = configFor(settings.address, settings.host);

// Compile real production output in memory. Only the deferred import changes.
// The bundler, not the fixture, decides which filenames change as a result.
async function compile(price) {
  const { outputFiles } = await build({
    entryPoints: ['store.js'],
    bundle: true,
    minify: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    outdir: 'dist',
    entryNames: 'assets/[name]-[hash]',
    chunkNames: 'assets/[name]-[hash]',
    write: false,
    plugins: [
      {
        name: 'sample-shop',
        setup(api) {
          api.onResolve({ filter: /.*/ }, ({ path }) => ({ path, namespace: 'shop' }));
          api.onLoad({ filter: /store\.js$/ }, () => ({
            contents:
              'document.querySelector("button").onclick=async()=>{const {quote}=await import("./quote.js");document.querySelector("output").textContent=quote()}',
          }));
          api.onLoad({ filter: /quote\.js$/ }, () => ({
            contents: 'export function quote(){return ' + price + '}',
          }));
        },
      },
    ],
  });
  const files = new Map();
  function add(path, text) {
    files.set(path, {
      path,
      text,
      size: Buffer.byteLength(text),
      digest: createHash('sha256').update(text).digest('hex'),
    });
  }
  for (const file of outputFiles) add('assets/' + basename(file.path), file.text);
  const name = (prefix) => [...files.keys()].find((p) => p.startsWith('assets/' + prefix + '-'));
  const entry = name('store'),
    lazy = name('quote');
  assert.ok(entry && lazy);
  add(
    'index.html',
    '<title>Shop</title><button>Get quote</button><output></output><script type="module" src="/' +
      entry +
      '"></script>'
  );
  add('404.html', '<h1>Sorry</h1>');
  const site = { files, name: 'shop', notes: [] };
  return { entry, lazy, build: { site, scan: analyze(site, config) } };
}

test('a minified split bundle changes both filenames and breaks opposite tabs on deploy and rollback', async () => {
  const old = await compile(12),
    next = await compile(14);
  assert.notEqual(old.entry, next.entry);
  assert.notEqual(old.lazy, next.lazy);
  const ctx = {
    settings,
    config,
    task: 'compare',
    demo: false,
    old: old.build,
    next: next.build,
    visit: {
      origin: 'https://shop.example',
      skipped: 0,
      notes: [],
      requests: ['/', '/' + old.entry, '/' + old.lazy].map((pathname, i) => ({
        pathname,
        order: i + 1,
        type: i ? 'script' : 'document',
      })),
    },
  };
  const result = review(ctx).report;
  assert.equal(result.timing.total, 4);
  assert.equal(result.timing.failing, 2);
  assert.deepEqual(
    result.replay.map((s) => atCut(s, 0).path),
    ['/', '/' + next.entry, '/' + next.lazy]
  );
  assert.equal(atCut(result.replay[2], 1).path, '/' + old.lazy);
  assert.equal(result.rollback.checked, 2);
  assert.equal(result.rollback.broken, 2);
  assert.deepEqual(result.rollback.timing, {
    matched: 2,
    atRisk: 2,
    pairs: 6,
    exposed: 2,
    uncertain: 0,
  });
  assert.deepEqual(result.rollback.findings.find((f) => f.path === '/' + next.lazy).window, {
    latestDeploy: 0,
    sourceStep: 2,
    requestStep: 3,
  });
  const fixed = review(ctx, { keep: [old.entry, old.lazy], redirects: [] }).report;
  assert.equal(fixed.timing.clear, 4);
  assert.equal(fixed.totals.broken, 0);
  assert.equal(fixed.rollback.timing.exposed, 2);
});
