import type { Config, Site } from './types.ts';

export interface PageRoute {
  target?: string;
  pathname: string;
  hash: string;
  via?: string;
  problem?: string;
  external?: string;
  review?: string;
}

type Captures = Map<string, string>;
type Matcher = (pathname: string) => Captures | undefined;

interface Rule {
  line: number;
  status: number;
  destination: string;
  reason?: string;
}

interface PatternRule extends Rule {
  match: Matcher;
}

const ROUTE_ORIGIN = 'https://pathlift.invalid';
const MAX_STATIC = 2_000;
const MAX_DYNAMIC = 100;
const MAX_RULE_LENGTH = 1_000;
const MAX_FILE_LENGTH = 2_200_000;
const MAX_FILE_LINES = 50_000;
const MAX_RULE_NOTES = 30;
const MAX_HOPS = 12;
const MAX_PATH_LENGTH = 8_192;
const REDIRECT_STATUSES = new Set([200, 301, 302, 303, 307, 308]);

function normalizeEscapes(pathname: string): string {
  return pathname.replace(/%[\da-f]{2}/gi, (escape) => escape.toUpperCase());
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type Part = { start: string; end: string; name?: string; splat?: boolean };

function compilePattern(source: string): Matcher | undefined {
  const parts: Part[] = [];
  const names = new Set<string>();
  let splat = -1;

  for (const segment of source.split('/')) {
    const matches = Array.from(segment.matchAll(/\*|:([A-Za-z]\w*)/g));
    if (matches.length > 1) return;
    const token = matches[0];
    if (!token) {
      parts.push({ start: segment, end: '' });
      continue;
    }

    const isSplat = token[0] === '*';
    const name = isSplat ? 'splat' : token[1];
    if (names.has(name)) return;
    if (isSplat) splat = parts.length;
    names.add(name);
    parts.push({
      start: segment.slice(0, token.index),
      end: segment.slice(token.index + token[0].length),
      name,
      splat: isSplat,
    });
  }

  return (pathname) => {
    const segments = pathname.split('/');
    // In /dir/* the preceding slash is required, even if the splat is empty.
    if (splat === -1 ? segments.length !== parts.length : segments.length < parts.length) return;
    const captures: Captures = new Map();
    const extra = segments.length - parts.length;
    for (const [index, part] of parts.entries()) {
      const offset = splat >= 0 && index > splat ? extra : 0;
      const text = part.splat
        ? segments.slice(index, index + extra + 1).join('/')
        : segments[index + offset];
      if (!part.name) {
        if (text !== part.start) return;
        continue;
      }

      const minimum = part.start.length + part.end.length + Number(!part.splat);
      if (text.length < minimum || !text.startsWith(part.start) || !text.endsWith(part.end)) return;
      captures.set(part.name, text.slice(part.start.length, text.length - part.end.length));
    }
    return captures;
  };
}

function parseRules(site: Site) {
  const notes: string[] = [];
  const literals = new Map<string, Rule>();
  const patterns: PatternRule[] = [];
  let issue: string | undefined;
  const file = site.files.get('_redirects');
  if (!file) return { literals, patterns, notes, issue };
  if (file.text === undefined || file.readError || file.text.length > MAX_FILE_LENGTH) {
    issue = 'Review _redirects. Its contents could not be checked within the preview limits.';
    return { literals, patterns, notes: [issue], issue };
  }

  let statics = 0;
  let dynamics = 0;
  let additionalNotes = 0;
  const addNote = (note: string) => {
    if (notes.length < MAX_RULE_NOTES) notes.push(note);
    else additionalNotes++;
  };
  const lines = file.text.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  if (lines.length > MAX_FILE_LINES) {
    issue = "Review _redirects. The file exceeds the preview's line limit.";
    return { literals, patterns, notes: [issue], issue };
  }

  for (const [index, raw] of lines.entries()) {
    const text = raw.trim();
    if (!text || text.startsWith('#')) continue;
    const [source, destination = '', code = '302', ...other] = text
      .slice(0, MAX_RULE_LENGTH + 1)
      .split(/\s+/);
    const line = index + 1;
    const location = `_redirects:${line}`;

    if (!source.startsWith('/') || source.startsWith('//') || source.includes('\\')) {
      addNote(`Review ${location}. The source must be a site pathname.`);
      continue;
    }

    const pathSource = source.split(/[?#]/, 1)[0];
    const encoded = normalizeEscapes(new URL(pathSource, ROUTE_ORIGIN).pathname);
    const dynamicToken = /\*|:[A-Za-z]\w*/.exec(encoded);
    if (dynamicToken ? ++dynamics > MAX_DYNAMIC : ++statics > MAX_STATIC) {
      issue = `Review ${location}. _redirects exceeds the Pages rule limit.`;
      break;
    }

    const status = Number(code);
    let reason: string | undefined;
    if (text.length > MAX_RULE_LENGTH) {
      reason = 'The rule exceeds the Pages line length limit.';
    } else if (!destination || other.length || source !== pathSource) {
      reason = 'The rule has a condition or an unsupported format.';
    } else if (!/^\d{3}$/.test(code) || !REDIRECT_STATUSES.has(status)) {
      reason = 'The response status is unsupported.';
    }

    if (dynamicToken) {
      const compiled = compilePattern(encoded);
      const prefix = encoded.slice(0, dynamicToken.index);
      const depth = encoded.split('/').length;
      const hasSplat = encoded.includes('*');
      const match: Matcher = (pathname) => {
        if (!pathname.startsWith(prefix)) return;
        if (compiled) return compiled(pathname);
        if (hasSplat || pathname.split('/').length === depth) return new Map();
      };
      if (!compiled) reason ??= 'The URL pattern requires manual verification.';
      patterns.push({ line, status, destination, reason, match });
    } else if (!literals.has(encoded)) {
      literals.set(encoded, { line, status, destination, reason });
    }
    if (reason) addNote(`Review ${location}. ${reason}`);
  }

  if (issue) notes.push(issue);
  if (additionalNotes) notes.push(additionalNotes + ' more _redirects lines require review.');
  return { literals, patterns, notes, issue };
}

function insidePrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix) || pathname === prefix.slice(0, -1);
}

function mayServeAppShell(site: Site, pathname: string, prefix: string): boolean {
  if (!site.files.has('index.html') || !insidePrefix(pathname, prefix)) return false;
  const segments = pathname.slice(prefix.length).split('/').map(decode);
  const leaf = segments.pop() ?? '';
  if (leaf.includes('.') || [leaf, ...segments].some((segment) => segment.includes('/')))
    return false;

  while (segments.length) {
    if (site.files.has(`${segments.join('/')}/404.html`)) return false;
    segments.pop();
  }
  return !site.files.has('404.html');
}

export function createRouter(
  site: Site,
  config: Config,
  resolve: (pathname: string) => string | undefined
) {
  if (!config.cloudflare) {
    return {
      notes: [],
      route(pathname: string, hash = ''): PageRoute {
        return { target: resolve(pathname), pathname, hash };
      },
    };
  }

  const base = new URL(config.url);
  const prefix = normalizeEscapes(base.pathname);
  const rules = parseRules(site);

  function resolveAsset(pathname: string): string | undefined {
    const target = resolve(pathname);
    // Pages processes the root host configuration without serving it as a static asset.
    return target === '_redirects' ? undefined : target;
  }

  return {
    notes: rules.notes,
    route(pathname: string, hash = ''): PageRoute {
      if (rules.issue) return { pathname, hash, review: rules.issue };

      const seen = new Set<string>();
      const steps: string[] = [];

      while (true) {
        const request = normalizeEscapes(pathname);
        const via = steps.join(' → ') || undefined;
        if (seen.has(request)) {
          return {
            pathname,
            hash,
            via,
            problem: 'Redirect loop',
            review: 'The redirect chain revisits a pathname.',
          };
        }
        if (request.length > MAX_PATH_LENGTH) {
          return { pathname, hash, via, review: 'The pathname exceeds the preview limit.' };
        }

        let rule = rules.literals.get(request);
        let captures: Captures | undefined;
        for (const pattern of rules.patterns) {
          if (rule && pattern.line >= rule.line) break;
          captures = pattern.match(request);
          if (captures) {
            rule = pattern;
            break;
          }
        }

        if (!rule) {
          const target = resolveAsset(pathname);
          const review =
            target === undefined && mayServeAppShell(site, request, prefix)
              ? 'Pages can serve index.html here. Verify that the client-side router handles this URL.'
              : undefined;
          return { target, pathname, hash, via, review };
        }

        if (steps.length === MAX_HOPS) {
          return {
            pathname,
            hash,
            via,
            review: `The redirect chain exceeds ${MAX_HOPS} preview steps.`,
          };
        }

        const location = `_redirects:${rule.line}`;
        steps.push(
          REDIRECT_STATUSES.has(rule.status) ? location + ' (' + rule.status + ')' : location
        );
        const rulePath = { pathname, hash, via: steps.join(' → ') };
        if (rule.reason) return { ...rulePath, review: `Review ${location}. ${rule.reason}` };

        let unknownCapture = false;
        const destination = rule.destination.replace(/:([A-Za-z]\w*)/g, (_, name: string) => {
          const value = captures?.get(name);
          if (value === undefined) unknownCapture = true;
          return value ?? '';
        });
        if (unknownCapture || destination.length > MAX_PATH_LENGTH || destination.includes('\\')) {
          return { ...rulePath, review: `Review the destination in ${location}.` };
        }

        const rootRelative = rule.destination.startsWith('/') && !rule.destination.startsWith('//');
        const explicitOrigin = /^(https?:\/\/|\/\/)/i.test(rule.destination);
        let address: URL;
        try {
          address = new URL(destination, base);
        } catch {
          return { ...rulePath, review: 'Review the URL in ' + location + '.' };
        }
        if (
          (!rootRelative && !explicitOrigin) ||
          !['http:', 'https:'].includes(address.protocol) ||
          address.username ||
          address.password ||
          (rootRelative && (destination.startsWith('//') || address.origin !== base.origin))
        ) {
          return {
            ...rulePath,
            review: `Review ${location}. The destination format is unsupported.`,
          };
        }

        const nextPath = address.pathname;
        if (rule.status === 200) {
          if (!rootRelative || !insidePrefix(normalizeEscapes(nextPath), prefix)) {
            return {
              ...rulePath,
              review: `Review ${location}. The rewrite points outside the selected build.`,
            };
          }
          const target = resolveAsset(nextPath);
          const review =
            target === undefined && mayServeAppShell(site, normalizeEscapes(nextPath), prefix)
              ? `Review ${location}. Pages can serve index.html for the missing rewrite destination.`
              : undefined;
          return { ...rulePath, target, review };
        }

        const nextHash = destination.includes('#') ? decode(address.hash.slice(1)) : hash;
        if (explicitOrigin && (!config.knownOrigin || address.origin !== base.origin)) {
          if (!destination.includes('#') && hash) address.hash = encodeURIComponent(hash);
          return { ...rulePath, pathname: nextPath, hash: nextHash, external: address.href };
        }
        if (!insidePrefix(normalizeEscapes(nextPath), prefix)) {
          return {
            ...rulePath,
            pathname: nextPath,
            hash: nextHash,
            review: `Review ${location}. The redirect leaves the selected build's URL prefix.`,
          };
        }

        seen.add(request);
        pathname = nextPath;
        hash = nextHash;
      }
    },
  };
}
