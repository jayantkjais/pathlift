import { label, plainPath } from './config.ts';
import { createRouter } from './pages.ts';
import { resolvePath } from './scan.ts';
import type { Build, Check } from './model.ts';
import type { Config, Reference } from './types.ts';

export type Resolver = ReturnType<typeof routes>;
export function routes(build: Build, config: Config) {
  const { site, scan } = build;
  const prefix = new URL(config.url).pathname;
  const router = createRouter(site, config, (p) => resolvePath(site.files, p, config));
  const cache = new Map<string, Check>();
  let bytes = 0;
  function trace(pathname: string, hash = ''): Check {
    const path = label(pathname, hash);
    const found = cache.get(path);
    if (found) return found;
    const routed = router.route(pathname, hash);
    const { target, via } = routed;
    const end = label(routed.pathname, routed.hash);
    const result: Check = { path, target, via, end, status: 'pass' };
    function fail(reason: string, review = false) {
      result.reason = reason;
      result.status = review ? 'review' : 'broken';
    }
    if (routed.problem) fail(routed.problem);
    else if (routed.external) {
      result.end = new URL(routed.external).origin + routed.pathname;
      fail('Redirect leaves this site', true);
    } else if (routed.review) fail(routed.review, true);
    else if (target === undefined) {
      if (!pathname.startsWith(prefix) && pathname !== prefix.slice(0, -1))
        fail('Outside deployment path');
      else fail(via ? 'Missing redirect destination' : 'File not found');
    } else if (site.files.get(target)?.readError) fail('Unreadable file');
    else {
      const page = scan.pages.get(target);
      const anchor = routed.hash.split(':~:')[0];
      if (page && anchor && anchor.toLowerCase() !== 'top' && !page.anchors.has(anchor))
        fail('Anchor not found');
      else if (target === '404.html' && via) fail('Redirect points to an error page');
    }
    if (bytes < 8 * 1024 * 1024 && cache.size < 40000) {
      cache.set(path, result);
      bytes += path.length + end.length + 160;
    }
    return result;
  }
  function reference(ref: Reference): Check {
    if (!ref.pathname)
      return {
        path: ref.source + ':' + ref.line,
        end: '',
        status: 'broken',
        reason: ref.reason ?? 'Invalid URL',
      };
    const check = trace(ref.pathname, ref.hash);
    if (!check.via && ref.reason === 'Filename case' && !check.target)
      return { ...check, status: 'broken', reason: ref.reason };
    if (!check.via && check.target && check.target === ref.target && ref.hash) {
      const resolved: Check =
        ref.reason === 'Anchor not found'
          ? { ...check, status: 'broken', reason: ref.reason }
          : check.reason === 'Anchor not found'
            ? { ...check, status: 'pass', reason: undefined }
            : check;
      if (ref.attr.startsWith('use[')) return resolved;
      return resource(resolved, ref.kind ?? ref.attr);
    }
    if (ref.attr.startsWith('use[') && ref.hash) return check;
    return resource(check, ref.kind ?? ref.attr);
  }
  function inspect(input: string) {
    const { pathname, hash } = plainPath(input.trim(), config);
    return trace(pathname, hash);
  }
  return { trace, inspect, reference, notes: router.notes };
}

export function isNavigation(ref: Reference) {
  return (
    /^(?:a|area|iframe|frame)\[/.test(ref.attr) ||
    (ref.kind !== 'style' &&
      ref.attr === 'link[href]' &&
      !/\.[a-z\d]{1,10}$/i.test(ref.pathname.replace(/\.html?$/i, '')))
  );
}

export function resource(check: Check, type: string): Check {
  // Constructing a URL has no network side effect. The value may be a
  // directory, a share link, or an endpoint that never gets requested.
  if (type === 'new URL()' && check.status === 'broken')
    return { ...check, status: 'review', reason: 'Constructed URL needs review' };
  if (check.status !== 'pass' || !check.target) return check;
  if (['import', 'export from', 'import()'].includes(type) && /\.html?$/i.test(check.target))
    return { ...check, status: 'broken', reason: 'Module import points to HTML' };
  if (type === 'script' || type === 'script[src]') {
    if (!/\.[cm]?js$/i.test(check.target))
      return { ...check, status: 'broken', reason: 'Script points to the wrong file type' };
  } else if (type === 'style' || (type === 'link[href]' && /\.css$/i.test(check.path))) {
    if (!/\.css$/i.test(check.target))
      return { ...check, status: 'broken', reason: 'Stylesheet points to the wrong file type' };
  } else if (
    /^(?:image|font|media|manifest|img\[|CSS |style |video\[|audio\[|source\[|track\[|use\[|image\[)/.test(
      type
    ) &&
    /\.html?$/i.test(check.target)
  )
    return { ...check, status: 'broken', reason: 'Asset points to HTML' };
  return check;
}

export function advice(reason: string, fix?: string, via?: string) {
  if (fix && !via)
    return 'Update the reference to ' + fix.split('?')[0] + '. Check the capitalization.';
  if (reason === 'Constructed URL needs review')
    return 'Check how this URL is used. Constructing it does not prove the browser requests a file.';
  if (reason === 'Outside deployment path')
    return 'Include the site’s base path, or set the deployment address to the folder that will actually be served.';
  if (reason === 'Filename case')
    return 'Use the exact letters from the filename. A link that works on a Mac may fail on the host.';
  if (reason === 'Anchor not found')
    return 'Keep the original id on the destination page or add an anchor with that id beside the new heading.';
  if (reason === 'Redirect loop')
    return 'Remove the circular rule or point it at the final destination.';
  if (reason === 'File not found')
    return 'Restore the file at this path or update the reference to an existing file.';
  if (reason === 'Missing redirect destination')
    return 'Point the matching redirect straight at a page that exists in the new build.';
  if (reason.startsWith('Unreadable'))
    return 'Check the original file and export the site again. Text files should be UTF-8.';
  if (reason.startsWith('Invalid') || reason === 'Unsupported path')
    return 'Check the URL format, encoding and document base at the reported line.';
  if (reason.startsWith('Pages can serve'))
    return 'Open this address directly on a preview deployment. A 200 response can still show the wrong page.';
  if (/wrong file type|points to HTML/.test(reason))
    return 'Serve the actual resource at this address. Check catch-all rewrites and file extensions.';
  return 'Test this request on a preview deployment before publishing.';
}
