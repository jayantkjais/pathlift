import { parse, type AnyNode } from 'acorn';
import { Parser } from 'htmlparser2';
import { sourcePath } from './config.ts';
import { createRouter } from './pages.ts';
import { lineFinder } from './parse-html.ts';
import { resolvePath } from './scan.ts';
import type { Config, Reference, Scan, Site } from './types.ts';

const JS = /\.[cm]?js$/i;
const WEB = /^https?:$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const JS_MIME =
  /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;
const UNSAFE_PATH =
  /[\\\u0000-\u001f\u007f]|%(?:00|2f|5c)|(?:^|\/)(?:%2e(?:%2e|\.)?|\.%2e)(?=\/|$)/i;
const LIMIT = {
  source: 1024 * 1024,
  sourceTotal: 12 * 1024 * 1024,
  tokens: 120000,
  nesting: 256,
  tokensTotal: 600000,
  references: 25000,
  contexts: 8000,
  url: 8192,
  urlTotal: 8 * 1024 * 1024,
};

type Mode = 'module' | 'script';
type Edge = {
  attr: 'import' | 'export from' | 'import()' | 'new URL()';
  line: number;
  raw?: string;
  module: boolean;
};
type Job = { file: string; base: URL; mode: Mode; map: boolean };
type Entry = { line: number; mode: Mode; src?: string; code?: string };
type Issue = 'Invalid URL' | 'Unsupported path' | 'Outside deployment path';
type Resolution = { url?: URL; problem?: Issue };

function node(value: unknown): value is AnyNode {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as AnyNode).type === 'string' &&
    typeof (value as AnyNode).start === 'number'
  );
}

function literal(expression: AnyNode | null | undefined): string | undefined {
  if (expression?.type === 'Literal' && typeof expression.value === 'string')
    return expression.value;
  if (expression?.type === 'TemplateLiteral' && expression.expressions.length === 0)
    return expression.quasis[0]?.value.cooked ?? undefined;
}

function named(value: AnyNode | undefined, identifier: string): boolean {
  return value?.type === 'Identifier' && value.name === identifier;
}

function importMetaUrl(expression: AnyNode | undefined): boolean {
  if (expression?.type !== 'MemberExpression' || expression.object.type !== 'MetaProperty')
    return false;
  const property = expression.computed
    ? literal(expression.property) === 'url'
    : named(expression.property, 'url');
  return (
    property && named(expression.object.meta, 'import') && named(expression.object.property, 'meta')
  );
}

function containsBinding(pattern: unknown): boolean {
  const stack = [pattern];
  while (stack.length) {
    const current = stack.pop();
    if (!node(current)) continue;
    if (named(current, 'URL')) return true;
    if (current.type === 'AssignmentPattern') stack.push(current.left);
    if (current.type === 'RestElement') stack.push(current.argument);
    if (current.type === 'ArrayPattern')
      for (const element of current.elements) stack.push(element);
    if (current.type === 'ObjectPattern')
      for (const property of current.properties)
        stack.push(property.type === 'RestElement' ? property.argument : property.value);
  }
  return false;
}

function shadowsUrl(current: AnyNode): boolean {
  switch (current.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return (
        ('id' in current && containsBinding(current.id)) || current.params.some(containsBinding)
      );
    case 'ClassDeclaration':
    case 'ClassExpression':
      return containsBinding(current.id);
    case 'VariableDeclarator':
      return containsBinding(current.id);
    case 'CatchClause':
      return containsBinding(current.param);
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
      return containsBinding(current.local);
    case 'AssignmentExpression':
      return containsBinding(current.left);
    default:
      return false;
  }
}

function moduleType(attributes: { key: AnyNode; value: AnyNode }[]): boolean {
  return !attributes.some(
    ({ key, value }) =>
      (named(key, 'type') || literal(key) === 'type') &&
      literal(value) !== undefined &&
      literal(value) !== 'javascript'
  );
}

function edgesFrom(program: AnyNode): Edge[] {
  const edges: Edge[] = [];
  const stack = [program];
  let shadowed = false;
  while (stack.length) {
    const current = stack.pop()!;
    shadowed ||= shadowsUrl(current);
    const line = current.loc?.start.line ?? 1;
    switch (current.type) {
      case 'ImportDeclaration':
        edges.push({
          attr: 'import',
          line,
          raw: literal(current.source),
          module: moduleType(current.attributes ?? []),
        });
        break;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (current.source)
          edges.push({
            attr: 'export from',
            line,
            raw: literal(current.source),
            module: moduleType(current.attributes ?? []),
          });
        break;
      case 'ImportExpression':
        edges.push({ attr: 'import()', line, raw: literal(current.source), module: true });
        break;
      case 'NewExpression':
        if (named(current.callee, 'URL') && importMetaUrl(current.arguments[1]))
          edges.push({
            attr: 'new URL()',
            line,
            raw: literal(current.arguments[0]),
            module: false,
          });
        break;
    }

    // Only Acorn-created AST nodes reach this walk. Use a stack for deeply nested expressions.
    const values: unknown[] = Object.values(current);
    for (let i = values.length - 1; i >= 0; i--) {
      const value = values[i];
      if (node(value)) stack.push(value);
      else if (Array.isArray(value))
        for (let j = value.length - 1; j >= 0; j--) if (node(value[j])) stack.push(value[j]);
    }
  }
  if (shadowed)
    return edges.map((edge) => (edge.attr === 'new URL()' ? { ...edge, raw: undefined } : edge));
  return edges;
}

function htmlScripts(markup: string, maxEntries: number) {
  const entries: Entry[] = [];
  const lineAt = lineFinder(markup);
  let base: string | undefined;
  let map = false;
  let inert = 0;
  let excess = false;
  let bodyStart: number | undefined;
  let bodyLine = 1;

  function record(entry: Entry) {
    if (entries.length >= maxEntries) excess = true;
    else entries.push(entry);
  }

  const parser = new Parser({
    onopentag(tag, attrs) {
      if (tag === 'template' || tag === 'noscript') inert++;
      if (inert || parser.isInForeignContext()) return;
      if (tag === 'base' && base === undefined && Object.hasOwn(attrs, 'href')) base = attrs.href;
      if (
        tag === 'link' &&
        (attrs.rel ?? '')
          .toLowerCase()
          .split(/[\t\n\f\r ]+/)
          .includes('modulepreload') &&
        attrs.href
      )
        record({ line: lineAt(parser.startIndex), mode: 'module', src: attrs.href });
      if (tag !== 'script') return;
      const type = (attrs.type ?? '').trim().toLowerCase();
      if (type === 'importmap') {
        map = true;
        return;
      }
      const mode = type === 'module' ? 'module' : 'script';
      if (type && type !== 'module' && !JS_MIME.test(type)) return;
      if (Object.hasOwn(attrs, 'src')) {
        if (attrs.src.trim()) record({ line: lineAt(parser.startIndex), mode, src: attrs.src });
      } else if (mode === 'module') {
        if (entries.length >= maxEntries) excess = true;
        else {
          bodyStart = parser.endIndex + 1;
          bodyLine = lineAt(bodyStart);
        }
      }
    },
    onclosetag(tag, implied) {
      if (tag === 'template' || tag === 'noscript') inert--;
      if (tag !== 'script' || bodyStart === undefined) return;
      record({
        line: bodyLine,
        mode: 'module',
        code: markup.slice(bodyStart, implied ? markup.length : parser.startIndex),
      });
      bodyStart = undefined;
    },
  });
  parser.end(markup);
  return { base, entries, map, excess };
}

function urlPath(value: string): string {
  return value.split(/[?#]/, 1)[0];
}

function normalizedPath(value: string): string {
  return value.replace(/%[\da-f]{2}/gi, (part) => part.toUpperCase());
}

function urlAddress(raw: string, base: URL, deployment: URL, knownOrigin: boolean): Resolution {
  if (raw.length > LIMIT.url) return { problem: 'Unsupported path' };
  const value = raw.trim().replace(/[\t\r\n]/g, '');
  const scheme = SCHEME.exec(value)?.[0].toLowerCase();
  if (scheme && !WEB.test(scheme)) return {};
  if (!knownOrigin && (scheme || value.startsWith('//'))) return {};
  let url: URL;
  try {
    url = new URL(value, base);
    if (!WEB.test(url.protocol) || url.origin !== deployment.origin) return {};
    if (url.username || url.password) return { problem: 'Invalid URL' };
    decodeURIComponent(url.pathname);
    decodeURIComponent(url.hash);
  } catch {
    return { problem: 'Invalid URL' };
  }
  if (
    UNSAFE_PATH.test(urlPath(value)) ||
    UNSAFE_PATH.test(url.pathname) ||
    url.pathname.includes('//')
  )
    return { problem: 'Unsupported path' };
  const path = decodeURIComponent(url.pathname);
  const prefix = decodeURIComponent(deployment.pathname);
  const problem =
    path.startsWith(prefix) || path === prefix.slice(0, -1) ? undefined : 'Outside deployment path';
  return { url, problem };
}

function isModuleSpecifier(raw: string): boolean {
  return (
    raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || SCHEME.test(raw.trim())
  );
}

const TOKEN_LIMIT = Symbol('Token limit');
const OPENS = new Set(['(', '[', '{', '${']);
const CLOSES = new Set([')', ']', '}']);

export function moduleEdges(
  site: Site,
  scan: Scan,
  config: Config
): { refs: Reference[]; notes: string[]; skipped: number } {
  const refs: Reference[] = [];
  const notes: string[] = [];
  const deployment = new URL(config.url);
  const router = createRouter(site, config, (pathname) =>
    resolvePath(site.files, pathname, config)
  );
  const queue: Job[] = [];
  const contexts = new Set<string>();
  const emitted = new Set<string>();
  const cached = new Map<string, Edge[]>();
  const omissions = new Map<string, { count: number; first?: string }>();
  let skipped = 0;
  let scriptEntries = 0;
  let chars = 0;
  let tokens = 0;
  let urlChars = 0;
  let reachedBudget = false;
  let usedStaticAssetAddress = false;

  function skip(reason?: string, location?: string) {
    skipped++;
    if (!reason) return;
    const existing = omissions.get(reason);
    if (existing) existing.count++;
    else omissions.set(reason, { count: 1, first: location });
  }

  function stop() {
    if (!reachedBudget) skip('Stopped the module graph at the inspection limit');
    reachedBudget = true;
  }

  function parseSource(code: string, mode: Mode, source: string, line: number): Edge[] {
    if (
      code.length > LIMIT.source ||
      chars + code.length > LIMIT.sourceTotal ||
      tokens >= LIMIT.tokensTotal
    ) {
      skip('JavaScript sources exceeded the inspection limit', source + ':' + line);
      return [];
    }
    chars += code.length;
    let fileTokens = 0;
    let nesting = 0;
    try {
      const program = parse(code, {
        ecmaVersion: 'latest',
        sourceType: mode,
        locations: true,
        onToken(token) {
          if (++fileTokens > LIMIT.tokens || ++tokens > LIMIT.tokensTotal) throw TOKEN_LIMIT;
          const label = token.type.label;
          if (OPENS.has(label) && ++nesting > LIMIT.nesting) throw TOKEN_LIMIT;
          if (CLOSES.has(label)) nesting--;
        },
      });
      return edgesFrom(program);
    } catch (error) {
      if (
        error === TOKEN_LIMIT ||
        error instanceof RangeError ||
        (error instanceof SyntaxError && error.message.startsWith('Not enough stack space'))
      )
        skip('JavaScript sources exceeded the token or nesting limit', source + ':' + line);
      else if (error instanceof SyntaxError) {
        const position = (error as SyntaxError & { loc?: { line: number } }).loc;
        skip(
          'JavaScript sources had unsupported or invalid syntax',
          source + ':' + (line + (position?.line ?? 1) - 1)
        );
      } else {
        throw error;
      }
      return [];
    }
  }

  function resolve(raw: string, base: URL): Resolution {
    const result = urlAddress(raw, base, deployment, config.knownOrigin);
    urlChars += result.url?.href.length ?? Math.min(raw.length, LIMIT.url);
    if (urlChars > LIMIT.urlTotal) stop();
    return result;
  }

  function enqueue(url: URL, mode: Mode, map: boolean) {
    const result = router.route(normalizedPath(url.pathname));
    if (!result.target || result.external || result.problem || result.review) return;
    if (!JS.test(result.target)) {
      // JSON/CSS import attributes do not enter the JavaScript parser.
      if (!/\.(?:html?|json|css|wasm)$/i.test(result.target))
        skip('JavaScript dependencies used a file type outside this scan', result.target);
      return;
    }
    const base = new URL(result.pathname, deployment);
    const key = JSON.stringify([result.target, base.pathname, mode, map]);
    if (contexts.has(key)) return;
    if (contexts.size >= LIMIT.contexts) {
      stop();
      return;
    }
    contexts.add(key);
    queue.push({ file: result.target, base, mode, map });
  }

  function inspect(edges: Edge[], source: string, firstLine: number, base: URL, map: boolean) {
    for (const edge of edges) {
      if (reachedBudget) return;
      const line = firstLine + edge.line - 1;
      const moduleSpecifier = edge.attr !== 'new URL()';
      if (edge.raw === undefined) {
        skip(
          'Computed imports or uncertain module asset URLs were not resolved',
          source + ':' + line
        );
        continue;
      }
      if (moduleSpecifier && map) {
        skip('Import-map-dependent references require a browser preview', source + ':' + line);
        continue;
      }
      const raw = edge.raw;
      if (moduleSpecifier && !isModuleSpecifier(raw)) {
        skip('Bare module specifiers require a browser or bundler mapping', source + ':' + line);
        continue;
      }
      const { url, problem } = resolve(raw, base);
      if (reachedBudget) return;
      if (!url && !problem) {
        skip();
        continue;
      }
      const pathname = url ? normalizedPath(url.pathname) : '';
      const hash = url ? decodeURIComponent(url.hash.slice(1)) : '';
      const key = JSON.stringify([source, line, edge.attr, raw, pathname, hash]);
      if (!emitted.has(key)) {
        if (refs.length >= LIMIT.references) {
          stop();
          return;
        }
        emitted.add(key);
        if (!moduleSpecifier) usedStaticAssetAddress = true;
        const target = url && !problem ? resolvePath(site.files, pathname, config) : undefined;
        refs.push({
          source,
          line,
          attr: edge.attr,
          raw,
          pathname,
          hash,
          target,
          reason: problem ?? (target ? undefined : 'File not found'),
        });
      }
      if (edge.module && url && problem !== 'Invalid URL' && problem !== 'Unsupported path')
        enqueue(url, 'module', map);
    }
  }

  for (const source of scan.pages.keys()) {
    if (reachedBudget) break;
    const text = site.files.get(source)?.text;
    if (text === undefined) continue;
    const { entries, base, map, excess } = htmlScripts(text, LIMIT.contexts - scriptEntries);
    if (map) skip('Pages with an import map are checked without applying the map', source);
    const documentUrl = new URL(sourcePath(source, config), deployment);
    let pageBase = documentUrl;
    if (base !== undefined) {
      try {
        pageBase = new URL(base, documentUrl);
        if (
          !WEB.test(pageBase.protocol) ||
          pageBase.username ||
          pageBase.password ||
          UNSAFE_PATH.test(urlPath(base)) ||
          UNSAFE_PATH.test(pageBase.pathname) ||
          decodeURIComponent(pageBase.pathname).includes('//')
        )
          throw new Error();
      } catch {
        if (entries.length)
          skip('Script entries on pages with invalid base URLs were not resolved', source);
        continue;
      }
    }
    for (const entry of entries) {
      if (reachedBudget) break;
      scriptEntries++;
      if (entry.src !== undefined) {
        const { url } = resolve(entry.src, pageBase);
        if (url && !reachedBudget) enqueue(url, entry.mode, map);
      } else if (entry.code) {
        inspect(
          parseSource(entry.code, entry.mode, source, entry.line),
          source,
          entry.line,
          pageBase,
          map
        );
      }
    }
    if (excess) stop();
  }

  for (let index = 0; index < queue.length && !reachedBudget; index++) {
    const job = queue[index];
    const key = JSON.stringify([job.file, job.mode]);
    let edges = cached.get(key);
    if (!edges) {
      const file = site.files.get(job.file);
      if (file?.text === undefined || file.readError) {
        skip('Reachable JavaScript files could not be read', job.file);
        edges = [];
      } else {
        edges = parseSource(file.text, job.mode, job.file, 1);
      }
      cached.set(key, edges);
    }
    inspect(edges, job.file, 1, job.base, job.map);
  }

  if (usedStaticAssetAddress)
    notes.push(
      'JavaScript asset URLs are static candidates. The code was not run to confirm requests.'
    );
  for (const [reason, { count, first }] of omissions) {
    notes.push(
      reason +
        (count > 1 ? ' (' + count + ')' : '') +
        (first ? '. First occurrence ' + first : '') +
        '.'
    );
  }
  return { refs, notes, skipped };
}
