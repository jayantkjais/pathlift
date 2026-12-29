import type { Config } from './types.ts';

export type Host = 'cloudflare' | 'pages' | 'static' | 'clean';
export type Upload = 'standard' | 'dashboard';
export type Task = 'check' | 'compare' | 'live' | 'page';
export interface Preferences {
  address: string;
  host: Host;
  upload: Upload;
  mustWork: string;
}
export const defaults: Preferences = {
  address: '',
  host: 'cloudflare',
  upload: 'standard',
  mustWork: '',
};
export const hostName: Record<Host, string> = {
  cloudflare: 'Cloudflare Pages',
  pages: 'GitHub Pages',
  static: 'Static server',
  clean: 'Clean URLs',
};
const invalidPath = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c|00)|[\u0000-\u0020\u007f\\?]/i;
export function configFor(address: string, host: Host): Config {
  let site = address.trim();
  const knownOrigin = !!site && !site.startsWith('/');
  if (!site) site = '/';
  if (invalidPath.test(site) || site.length > 2048 || site.includes('#') || site.startsWith('//'))
    throw new Error('Use a site address or a folder path without spaces, queries or # sections.');
  if (!knownOrigin) site = 'https://pathlift.invalid' + site;
  else if (!/^https?:\/\//i.test(site)) {
    if (/^[a-z][a-z\d+.-]*:(?!\d+(?:\/|$))/i.test(site))
      throw new Error('Use an HTTP or HTTPS website address.');
    site = 'https://' + site;
  }
  let url: URL;
  try {
    if (!/^https?:\/\/[^/]+/i.test(site) || /^[^/]+:\/\/[^/]*@/.test(site)) throw new Error();
    url = new URL(site);
    if (
      /[\u0000-\u001f\u007f\\]/.test(decodeURIComponent(url.pathname)) ||
      url.username ||
      url.password ||
      !url.hostname ||
      url.pathname.includes('//')
    )
      throw new Error();
  } catch {
    throw new Error('Enter a valid site address, such as https://example.com/guide/.');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return {
    url: url.href,
    knownOrigin,
    clean: host === 'cloudflare' || host === 'clean',
    cloudflare: host === 'cloudflare',
  };
}

export function sourcePath(name: string, config: Config) {
  const parts = name.split('/').map(encodeURIComponent);
  const file = parts.at(-1) || '';
  if (file === 'index.html') parts[parts.length - 1] = '';
  else if (config.clean && /^[^.]+\.html$/.test(file)) parts[parts.length - 1] = file.slice(0, -5);
  return new URL(config.url).pathname + parts.join('/');
}
export function label(pathname: string, hash = '') {
  return pathname + (hash ? '#' + encodeURIComponent(hash) : '');
}

export function plainPath(value: string, config: Config) {
  if (
    !value ||
    value.length > 4096 ||
    value.startsWith('//') ||
    invalidPath.test(value) ||
    !/^(?:\/|https?:\/\/)/i.test(value)
  )
    throw new Error('Use a path such as /contact or /help#delivery. Leave out the query string.');
  let u: URL;
  try {
    u = new URL(value, config.url);
    if (
      /[\u0000-\u001f\u007f\\]/.test(decodeURIComponent(u.pathname + u.hash)) ||
      u.pathname.includes('//')
    )
      throw new Error();
  } catch {
    throw new Error('One of the links contains an invalid URL or % escape.');
  }
  if (u.username || u.password || u.origin !== new URL(config.url).origin)
    throw new Error('Every link must be on the site you are checking.');
  return { pathname: u.pathname, hash: decodeURIComponent(u.hash.slice(1)) };
}

export function parseWatchList(text: string, config: Config) {
  if (text.length > 65536)
    throw new Error('The saved link list is too long. Try a smaller group of links.');
  const list = text
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (list.length > 250) throw new Error('Check up to 250 saved links at once.');
  const out = new Map<string, { pathname: string; hash: string }>();
  list.forEach((value, i) => {
    try {
      const u = plainPath(value, config);
      out.set(label(u.pathname, u.hash), u);
    } catch (error) {
      throw new Error('Saved link ' + (i + 1) + '. ' + (error as Error).message);
    }
  });
  return Array.from(out.values());
}
