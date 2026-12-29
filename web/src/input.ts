import type { Site, Config } from './types.ts';

export const PAGE_LIMIT = 4 * 1024 * 1024;
const sizeError = 'This page exceeds 4 MiB. Choose a previous ZIP or folder for a full comparison.';
function pageSite(bytes: Uint8Array, name: string): Site {
  if (bytes.length > PAGE_LIMIT) throw new Error(sizeError);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Choose a UTF-8 HTML page or the previous build folder.');
  }
  if (
    !/<(?:!doctype\s+html|html|head|body|main|script|title|a|p|div|h1)(?:\s|>)/i.test(text) ||
    text.includes('\0')
  )
    throw new Error('This does not look like HTML. Choose a saved copy of the published homepage.');
  return {
    name,
    files: new Map([['index.html', { path: 'index.html', size: bytes.length, text }]]),
    notes: [
      'Only the previous homepage was read. Its outgoing links are checked against the new files. Their prior health, deeper pages and scripts are unknown.',
    ],
  };
}
export async function readPage(file: File) {
  if (file.size > PAGE_LIMIT) throw new Error(sizeError);
  return pageSite(new Uint8Array(await file.arrayBuffer()), file.name);
}

export function publicURL(config: Config) {
  const u = new URL(config.url);
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !config.knownOrigin ||
    u.protocol !== 'https:' ||
    u.port ||
    h.startsWith('[') ||
    !h.includes('.') ||
    /(?:^|\.)(?:local|localhost|invalid|internal|intranet|home|test|lan|onion)$/.test(h) ||
    /^[\d.]+$/.test(h)
  )
    throw new Error('Use an HTTPS public website address or compare two saved builds instead.');
  return u;
}

// Exactly one opt-in CORS request, with no cookies, redirects, page execution or crawling.
export async function livePage(config: Config, request = fetch): Promise<Site> {
  const url = publicURL(config);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await request(url.href, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { Accept: 'text/html' },
    });
    if (!res.ok)
      throw new Error(
        'The site returned HTTP ' +
          res.status +
          '. Choose the live homepage address or a saved build.'
      );
    if (!/^text\/html(?:;|$)/i.test(res.headers.get('Content-Type') ?? '') || !res.body)
      throw new Error(
        'This address did not return HTML. Choose a public homepage or save the previous files.'
      );
    if (Number(res.headers.get('Content-Length')) > PAGE_LIMIT) throw new Error(sizeError);
    const reader = res.body.getReader();
    const buf = new Uint8Array(PAGE_LIMIT);
    let pos = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (pos + value.byteLength > PAGE_LIMIT) {
        ctrl.abort();
        throw new Error(sizeError);
      }
      buf.set(value, pos);
      pos += value.byteLength;
    }
    return pageSite(buf.subarray(0, pos), url.hostname + url.pathname);
  } catch (error) {
    if (ctrl.signal.aborted && (error as Error).message !== sizeError)
      throw new Error(
        'The homepage took longer than 12 seconds. Try a saved page or the previous ZIP.'
      );
    if (error instanceof TypeError)
      throw new Error(
        'The browser could not read this page. A redirect, a network error or the site’s cross-origin policy can cause this. Use the final HTTPS address, or save the homepage as HTML only and choose that file.'
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
