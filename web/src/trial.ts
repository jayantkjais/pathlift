import { plainPath, sourcePath } from './config.ts';
import { readSelected, zipFiles } from './files.ts';
import type { Build, Context, Trial } from './model.ts';
import { analyze } from './analyze.ts';
import { routes } from './trace.ts';
import type { SiteFile } from './types.ts';

export function isVersioned(path: string) {
  // Check the filename token, never the directory or the full slug. Avoid
  // suggesting human names such as "release-v1.js" as immutable assets.
  const base = path.slice(path.lastIndexOf('/') + 1);
  const stem = base.replace(
    /\.(?:css|[cm]?js|png|avif|webp|jpe?g|woff2?|ttf|otf|gif|mp[34]|webm)$/i,
    ''
  );
  if (stem === base) return false;
  const tokens = stem.split(/[._-]/);
  if (tokens.some((token) => /^[0-9a-f]{8,64}$/i.test(token))) return true;
  // esbuild's [hash] uses eight base32 characters. Require a digit and
  // a letter to avoid treating ordinary uppercase names as fingerprints.
  const last = tokens.at(-1)!;
  if (/^[A-Z2-7]{8}$/.test(last) && /[2-7]/.test(last) && /[A-Z]/.test(last)) return true;
  // A URL-safe bundler token can contain a separator. Test the last eight
  // characters at a token boundary, not the slug's combined letter cases.
  const suffix = /(?:^|[._-])([a-zA-Z0-9_-]{8})$/.exec(stem)?.[1];
  return [last, suffix].some(
    (s) =>
      !!s && s.length >= 8 && s.length <= 32 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)
  );
}
function safeToKeep(file: SiteFile | undefined): file is SiteFile {
  return (
    !!file?.digest &&
    !file.readError &&
    file.size > 0 &&
    file.size <= 25 * 1024 * 1024 &&
    isVersioned(file.path) &&
    !file.path.includes(':') &&
    !file.path
      .split('/')
      .some(
        (part) =>
          part.startsWith('.') ||
          part.endsWith('.') ||
          part.endsWith(' ') ||
          /^(?:functions|_worker\.js|_redirects|_headers|_routes\.json|con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(
            part
          )
      )
  );
}
export function couldKeep(ctx: Context, file: string | undefined, path: string) {
  if (!file || !ctx.old || ctx.next.site.files.has(file)) return false;
  const known = ctx.old.site.files.get(file);
  return safeToKeep(known) && sourcePath(file, ctx.config) === path;
}
export function redirectPath(s: string, ctx: Context) {
  const { pathname } = plainPath(s, ctx.config);
  if (
    !s.startsWith('/') ||
    /[:*#]/.test(s) ||
    /%(?:0[ad]|3a|2a|23|3f)/i.test(s) ||
    !pathname.startsWith(new URL(ctx.config.url).pathname)
  )
    throw new Error(
      'Use an exact path in the deployment folder. Leave out wildcards, queries and # sections.'
    );
  return pathname;
}
function folded(s: string) {
  return s.normalize('NFC').toLowerCase();
}
function checkNames(base: Build, extras: string[]) {
  const dir = new Set<string>(),
    names = new Set<string>();
  function record(s: string, validate: boolean) {
    s = folded(s);
    if (validate && (dir.has(s) || names.has(s)))
      throw new Error(
        'A proposed file would overwrite a file or directory. Check filename case and path.'
      );
    names.add(s);
    let i = s.indexOf('/');
    while (i >= 0) {
      const prefix = s.slice(0, i);
      if (validate && names.has(prefix))
        throw new Error('A proposed asset folder conflicts with an existing file.');
      dir.add(prefix);
      i = s.indexOf('/', i + 1);
    }
  }
  for (const s of base.site.files.keys()) record(s, false);
  for (const s of extras) record(s, true);
}

export function proposedBuild(
  ctx: Context,
  trial: Trial
): { build: Build; bytes: number; redirectText?: string } {
  const { config, next, old } = ctx;
  const { redirects, keep } = trial;
  if (!redirects.length && !keep.length) return { build: next, bytes: 0 };
  if (redirects.length > 100 || keep.length > 128)
    throw new Error('Test up to 100 redirects and 128 assets at once.');
  const site = { ...next.site, files: new Map(next.site.files) };
  let bytes = 0;
  const original = site.files.get('_redirects');
  const extras = keep.slice();
  if (redirects.length && !original) extras.push('_redirects');
  checkNames(next, extras);
  for (const file of keep) {
    const selected = old?.site.files.get(file);
    if (!safeToKeep(selected))
      throw new Error('Choose a versioned public asset with a verified original fingerprint.');
    bytes += selected.size;
    if (bytes > 48 * 1024 * 1024) throw new Error('Limit retained files to 48 MiB per patch.');
    site.files.set(file, selected);
  }
  let redirectText: string | undefined;
  if (redirects.length) {
    if (!config.cloudflare || (original && (original.readError || original.text === undefined)))
      throw new Error(
        'Redirect trials need a readable Cloudflare Pages _redirects file or no existing rules.'
      );
    const froms = new Set<string>();
    const lines = redirects.map((pair) => {
      const from = redirectPath(pair.from, ctx),
        to = redirectPath(pair.to, ctx);
      const key = from.replace(/%[0-9a-f]{2}/gi, (s) => s.toUpperCase());
      if (froms.has(key))
        throw new Error(
          'Remove the current trial for that path before trying a different destination.'
        );
      if (from === to || from.length + to.length + 5 > 1000)
        throw new Error('Choose a different destination and keep the rule under 1,000 characters.');
      froms.add(key);
      return from + ' ' + to + ' 301';
    });
    redirectText = lines.join('\n') + '\n' + (original?.text ?? '');
    const size = new TextEncoder().encode(redirectText).length;
    bytes += size;
    site.files.set('_redirects', { path: '_redirects', text: redirectText, size });
  }
  const build = { site, scan: analyze(site, config) };
  const resolver = routes(build, config);
  for (const { from } of redirects) {
    const result = resolver.inspect(from);
    if (result.status !== 'pass' || !result.target || !build.scan.pages.has(result.target))
      throw new Error(
        'Choose a destination that reaches an HTML page in this build. ' + (result.reason ?? '')
      );
  }
  for (const name of keep) {
    const result = resolver.trace(sourcePath(name, config));
    if (result.target !== name)
      throw new Error('A hosting rule takes priority over this file. Adjust that rule first.');
  }
  return { build, bytes, redirectText };
}

export async function fingerprint(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Reopen only selected paths and compare original bytes before exporting.
// Never copy wholesale from an uploaded archive or execute its contents.
export async function patchZip(
  ctx: Context,
  trial: Trial,
  previous: File[],
  example?: Map<string, Uint8Array>
) {
  const { redirectText } = proposedBuild(ctx, trial);
  const out = new Map<string, Uint8Array>();
  if (trial.keep.length) {
    const paths = new Set(trial.keep);
    const selected = example ?? (await readSelected(previous, paths));
    for (const path of paths) {
      const file = selected.get(path);
      if (!file || (await fingerprint(file)) !== ctx.old?.site.files.get(path)?.digest)
        throw new Error(
          'The previous files changed during this check. Reopen both builds before exporting.'
        );
      out.set(path, file);
    }
  }
  if (redirectText !== undefined) out.set('_redirects', new TextEncoder().encode(redirectText));
  if (!out.size) throw new Error('Choose a repair first.');
  return zipFiles(out);
}
