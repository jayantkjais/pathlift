import type { Config } from './types.ts';

type RequestType =
  | 'document'
  | 'script'
  | 'style'
  | 'image'
  | 'font'
  | 'media'
  | 'manifest'
  | 'other';

export interface Visit {
  origin: string;
  requests: { pathname: string; type: RequestType; order: number }[];
  skipped: number;
  notes: string[];
}

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_REQUESTS = 2_000;
const MAX_ADDRESS = 8_192;
const MAX_HEADERS = 512;
const BACKGROUND_SEGMENT =
  /(?:^|\/)(?:api|_api|graphql|analytics|telemetry|tracking|collect|beacon|ping|metrics)(?:[/.;]|$)/i;
const HOST_ENDPOINT =
  /(?:^|\/)(?:cdn-cgi\/rum|_vercel\/insights|\.netlify\/functions|_next\/data)(?:\/|$)/i;
const PRIVATE_SEGMENT =
  /(?:^|\/)(?:admin|private|auth|oauth2?|sso|login|logout|signin|signout|session|password-reset)(?:[/.;]|$)/i;
const UNSAFE_ESCAPE = /%(?:25)*(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i;
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=\/|$)/i;
const IP_HOST = /^(?:\d+\.){3}\d+$|^\[/;
const IP_SEGMENT = /\/(?:(?:\d{1,3}\.){3}\d{1,3}|\[?[\da-f]*:(?:[\da-f]*:)+[\da-f:.]*\]?)(?=\/|$)/i;

const RESOURCE_TYPES = new Map<string, RequestType>([
  ['document', 'document'],
  ['iframe', 'document'],
  ['frame', 'document'],
  ['script', 'script'],
  ['worker', 'script'],
  ['sharedworker', 'script'],
  ['serviceworker', 'script'],
  ['style', 'style'],
  ['stylesheet', 'style'],
  ['image', 'image'],
  ['font', 'font'],
  ['media', 'media'],
  ['audio', 'media'],
  ['video', 'media'],
  ['track', 'media'],
  ['texttrack', 'media'],
  ['manifest', 'manifest'],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function exceedsUtf8Limit(text: string): boolean {
  if (text.length > MAX_BYTES) return true;
  if (text.length * 3 <= MAX_BYTES) return false;

  let bytes = text.length;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint >= 0x800) bytes += 2;
    else if (codePoint >= 0x80) bytes++;
    if (bytes > MAX_BYTES) return true;
  }
  return false;
}

function harEntries(text: string): unknown[] {
  if (exceedsUtf8Limit(text))
    throw new Error('Use a HAR capture of 32 MiB or less. Capture a shorter visit and try again.');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(
      'This capture could not be read as JSON. Export the network log as a HAR from Chrome or Firefox.'
    );
  }
  const entries = record(record(parsed)?.log)?.entries;
  if (!Array.isArray(entries))
    throw new Error(
      'The capture is missing its HAR network entries. Export the network log again.'
    );
  if (entries.length > MAX_ENTRIES) {
    throw new Error(
      'The HAR contains more than 20,000 entries. Capture a shorter visit and try again.'
    );
  }
  return entries;
}

function decodedPath(pathname: string): string | undefined {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
}

function readAddress(value: string): { url: URL; decoded: string } | undefined {
  const delimiter = value.search(/[?#]/);
  const raw = delimiter === -1 ? value : value.slice(0, delimiter);
  if (raw.length > MAX_ADDRESS || /[\\\u0000-\u0020\u007f]/.test(raw)) return;
  const authority = /^https?:\/\/([^/]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes('@') || UNSAFE_ESCAPE.test(raw) || DOT_SEGMENT.test(raw))
    return;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (url.username || url.password || IP_HOST.test(url.hostname) || url.pathname.includes('//'))
    return;
  if (url.pathname.length > MAX_ADDRESS) return;
  const decoded = decodedPath(url.pathname);
  if (!decoded || IP_SEGMENT.test(decoded)) return;
  return { url, decoded };
}

function fetchMetadata(headers: unknown) {
  let destination: string | undefined;
  let mode: string | undefined;
  if (Array.isArray(headers)) {
    if (headers.length > MAX_HEADERS) return;
    for (const item of headers) {
      const header = record(item);
      if (typeof header?.name !== 'string' || typeof header.value !== 'string') continue;
      switch (header.name.toLowerCase()) {
        case 'sec-fetch-dest':
          if (destination !== undefined) return;
          destination = header.value.trim().toLowerCase();
          break;
        case 'sec-fetch-mode':
          if (mode !== undefined) return;
          mode = header.value.trim().toLowerCase();
          break;
      }
    }
  }
  return { destination, mode };
}

function typeFromMime(mime: string): RequestType | undefined {
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'document';
  if (mime === 'text/css') return 'style';
  if (/^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)(?:1\.[0-5])?$/.test(mime))
    return 'script';
  if (mime.startsWith('image/')) return 'image';
  if (
    mime.startsWith('font/') ||
    /^(?:application\/(?:vnd\.ms-fontobject|(?:x-)?font-[-\w]+))$/.test(mime)
  )
    return 'font';
  if (/^(?:audio|video)\//.test(mime) || mime === 'text/vtt') return 'media';
  if (mime === 'application/manifest+json') return 'manifest';
  if (['application/pdf', 'application/wasm', 'application/zip', 'text/plain'].includes(mime))
    return 'other';
}

function typeFromExtension(pathname: string): RequestType | undefined {
  if (/\.(?:html?|xhtml)$/i.test(pathname)) return 'document';
  if (/\.(?:[cm]?js)$/i.test(pathname)) return 'script';
  if (/\.css$/i.test(pathname)) return 'style';
  if (/\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(pathname)) return 'image';
  if (/\.(?:eot|otf|ttf|woff2?)$/i.test(pathname)) return 'font';
  if (/\.(?:aac|flac|m4[av]|mp[34]|ogg|og[av]|wav|webm|vtt)$/i.test(pathname)) return 'media';
  if (/\.webmanifest$/i.test(pathname)) return 'manifest';
  if (/\.(?:pdf|txt|wasm|zip)$/i.test(pathname)) return 'other';
}

function classify(
  entry: Record<string, unknown>,
  request: Record<string, unknown>,
  response: Record<string, unknown>,
  pathname: string
) {
  const fetch = fetchMetadata(request.headers);
  if (!fetch) return;
  const { destination, mode } = fetch;
  const resource =
    typeof entry._resourceType === 'string' ? entry._resourceType.toLowerCase() : undefined;
  const resourceType = resource && RESOURCE_TYPES.get(resource);
  const fetchType = destination && RESOURCE_TYPES.get(destination);
  if (resource && resource !== 'other' && !resourceType) return;
  if (destination !== undefined && !fetchType) return;

  const rawMime = record(response.content)?.mimeType;
  const mime = typeof rawMime === 'string' ? rawMime.split(';', 1)[0].trim().toLowerCase() : '';
  const mimeType = typeFromMime(mime);
  const extensionType = typeFromExtension(pathname);
  // A static extension supplies a hint when a cached or generic response has no useful MIME type.
  const genericMime = !mime || mime === 'application/octet-stream' || mime === 'text/plain';
  const type =
    resourceType ||
    fetchType ||
    (mode === 'navigate' ? 'document' : undefined) ||
    (genericMime ? (extensionType ?? mimeType) : mimeType);
  if (!type) return;
  if (type === 'document' && mode && mode !== 'navigate') return;
  if (type === 'other' && !extensionType && genericMime) return;
  if (type !== 'manifest' && /(?:\/|\+)json$|^text\/event-stream$/.test(mime)) return;

  const isFrame =
    destination === 'iframe' ||
    destination === 'frame' ||
    resource === 'iframe' ||
    resource === 'frame';
  const isNavigation =
    type === 'document' &&
    !isFrame &&
    (resource === 'document' ||
      destination === 'document' ||
      mode === 'navigate' ||
      mimeType === 'document');
  return { type, isNavigation };
}

function comparableEntry(value: unknown, prefix: string, configuredOrigin: string | undefined) {
  const entry = record(value);
  const request = record(entry?.request);
  const response = record(entry?.response);
  if (
    !entry ||
    !request ||
    !response ||
    request.method !== 'GET' ||
    typeof request.url !== 'string'
  )
    return;
  const status = response.status;
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    !((status >= 200 && status < 300) || status === 304)
  )
    return;

  const address = readAddress(request.url);
  if (!address) return;
  const { url, decoded } = address;
  if (configuredOrigin && url.origin !== configuredOrigin) return;
  if (!decoded.startsWith(prefix) && decoded !== prefix.slice(0, -1)) return;
  const relative = decoded.slice(prefix.length);
  if (
    BACKGROUND_SEGMENT.test(relative) ||
    HOST_ENDPOINT.test(relative) ||
    PRIVATE_SEGMENT.test(relative)
  )
    return;

  const classification = classify(entry, request, response, decoded);
  if (classification) return { origin: url.origin, pathname: url.pathname, ...classification };
}

export function parseVisit(text: string, config: Config): Visit {
  const entries = harEntries(text);
  const selected = readAddress(config.url);
  if (!selected || !selected.decoded.endsWith('/') || /[?#]/.test(config.url)) {
    throw new Error(
      'Enter the site address with a hostname and a valid folder prefix before importing a HAR.'
    );
  }
  const origin = config.knownOrigin ? selected.url.origin : undefined;
  const candidates: (NonNullable<ReturnType<typeof comparableEntry>> & { order: number })[] = [];
  let inferredOrigin: string | undefined;
  for (const [index, entry] of entries.entries()) {
    const request = comparableEntry(entry, selected.decoded, origin);
    if (!request) continue;
    candidates.push({ ...request, order: index + 1 });
    if (!origin && request.isNavigation) {
      if (inferredOrigin && inferredOrigin !== request.origin) {
        throw new Error(
          'The HAR includes navigation on more than one site. Enter the exact site address to compare.'
        );
      }
      inferredOrigin = request.origin;
    }
  }
  const visitOrigin = origin ?? inferredOrigin;
  if (!visitOrigin) {
    throw new Error(
      'No successful page navigation identified the site. Enter the exact site address or capture a page load first.'
    );
  }

  const requests: Visit['requests'] = [];
  const seen = new Set<string>();
  let overflow = 0;
  for (const request of candidates) {
    if (request.origin !== visitOrigin) continue;
    const { pathname, type, order } = request;
    const key = type + ':' + pathname.replace(/%[\da-f]{2}/gi, (escape) => escape.toUpperCase());
    if (seen.has(key)) continue;
    seen.add(key);
    if (requests.length < MAX_REQUESTS) requests.push({ pathname, type, order });
    else overflow++;
  }

  const notes: string[] = [];
  if (!config.knownOrigin) notes.push('Site selected from the first successful page navigation.');
  const skipped = entries.length - requests.length;
  const omitted = skipped - overflow;
  if (omitted)
    notes.push(
      omitted +
        (omitted === 1
          ? ' HAR entry was outside the comparison or duplicated a request.'
          : ' HAR entries were outside the comparison or duplicated requests.')
    );
  if (overflow)
    notes.push(overflow + ' additional requests exceeded the 2,000-request comparison limit.');
  if (!requests.length)
    notes.push(
      'No successful page or static resource requests matched the selected site and folder.'
    );
  return { origin: visitOrigin, requests, skipped, notes };
}
