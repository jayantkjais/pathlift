import { build, transform } from 'esbuild-wasm';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const read = (name) => readFile(name, 'utf8');
const b64 = async (name) => (await readFile(name)).toString('base64');
const policyHash = (s) =>
  "'sha256-" + createHash('sha256').update(s, 'utf8').digest('base64') + "'";
const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const { version } = JSON.parse(await read('package.json'));
const options = {
  // esbuild can retain the caller's directory when started outside web/.
  absWorkingDir: process.cwd(),
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  legalComments: 'none',
  minify: true,
  metafile: true,
  charset: 'utf8',
};
const worker = await build({
  ...options,
  entryPoints: ['src/worker.ts'],
  define: { 'import.meta.url': 'undefined' },
});
const app = await build({
  ...options,
  entryPoints: ['src/main.ts'],
});
// Quoted HTML examples and tokenizer regexes can put an HTML parser in
// its double-escaped script state. Escape '<' *after* bundling so the minifier
// cannot turn the literals back into tag boundaries.
const payload = JSON.stringify(worker.outputFiles[0].text).replaceAll('<', '\\u003c');
const script = app.outputFiles[0].text.replace(/\b__WORKER__\b/g, () => payload);
if (!script.includes(payload) || /<\/?script\b|<!--/i.test(script))
  throw new Error('Invalid inline worker boundary.');
const licenses = [await read('../LICENSE')];
const modules = new Set();
for (const graph of [app, worker]) {
  for (const name of Object.keys(graph.metafile.inputs)) {
    const pkg = name.match(/^(node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (pkg) modules.add(pkg[1]);
  }
}
for (const dir of [...modules].sort()) {
  const { name, version } = JSON.parse(await read(dir + '/package.json'));
  licenses.push(name + ' ' + version + '\n' + (await read(dir + '/LICENSE')));
}
for (const [name, p] of [
  ['Instrument Sans', 'fonts/OFL.txt'],
  ['JetBrains Mono', 'fonts/jetbrains-mono-OFL.txt'],
  ['Lucide', 'icons/LUCIDE-LICENSE.txt'],
]) {
  licenses.push(name + '\n' + (await read(p)));
}
const license = licenses.map((t) => t.trim()).join('\n\n──────────────\n\n');
const fonts =
  (await read('fonts/font.css')) +
  '\n@font-face{font-family:"JetBrains Mono";font-weight:400;font-display:swap;src:url(data:font/woff2;base64,' +
  (await b64('fonts/jetbrains-mono.woff2')) +
  ') format("woff2")}';
const ferry = await b64('src/ferry.svg');
const styles = (await read('src/app.css')).replace('__FERRY__', ferry);
const css = (
  await transform(
    fonts + '\n' + styles + '\n' + (await read('src/report.css')),
    { loader: 'css', minify: true, target: ['chrome110', 'firefox115', 'safari16.4'] }
  )
).code;
const policy = [
  "default-src 'none'",
  'script-src ' + policyHash(script),
  'style-src ' + policyHash(css),
  'img-src data:',
  'font-src data:',
  'worker-src blob:',
  'connect-src https:',
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');
const logo = await b64('../docs/brand/mark.svg');
let symbols = '';
for (const f of (await readdir('icons')).filter((f) => /^[a-z][a-z0-9-]*\.svg$/.test(f)).sort()) {
  const name = f.slice(0, -4);
  const inner = (await read('icons/' + f)).match(/<svg[^>]*>([\s\S]*?)<\/svg>/)?.[1];
  if (!inner || /<(?:script|foreignObject|image)|\son\w+=/i.test(inner))
    throw new Error('Invalid icon ' + f);
  symbols += '<symbol id="i-' + name + '" viewBox="0 0 24 24">' + inner.trim() + '</symbol>';
}
const template = await read('src/app.html');
const vars = {
  CSS: css,
  LOGO: logo,
  MAIN: script,
  LICENSES: escape(license),
  SYMBOLS: symbols,
  POLICY: policy,
  VERSION: version,
};
const html = template
  .replace(/\{\{([a-z0-9-]+)\}\}/g, (_, name) => {
    if (!symbols.includes('id="i-' + name + '"')) throw new Error('Missing icon ' + name);
    return '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  })
  .replace(/__([A-Z]+)__/g, (_, key) => {
    if (!Object.hasOwn(vars, key)) throw new Error('Unknown template key ' + key);
    return vars[key];
  });
await mkdir('dist', { recursive: true });
await writeFile('dist/index.html', html);
await writeFile('dist/Pathlift.html', html);
await writeFile('dist/THIRD_PARTY_NOTICES.txt', license + '\n');
console.log(
  'Pathlift ' +
    version +
    ' · ' +
    Math.round(Buffer.byteLength(html) / 1024) +
    ' KiB · ' +
    modules.size +
    ' bundled packages'
);
console.log(createHash('sha256').update(html).digest('hex') + '  Pathlift.html');
