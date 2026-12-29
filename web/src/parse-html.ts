import { Parser } from 'htmlparser2';
import { parseCss } from './parse-css.ts';
import type { Page } from './types.ts';

export interface Occurrence {
  line: number;
  attr: string;
  raw: string;
  kind?: 'style';
  css?: true;
}

const ATTRIBUTES = new Map<string, readonly string[]>([
  ['a', ['href']],
  ['area', ['href']],
  ['audio', ['src']],
  ['embed', ['src']],
  ['frame', ['src']],
  ['iframe', ['src']],
  ['image', ['href', 'xlink:href']],
  ['img', ['src']],
  ['input', ['src']],
  ['link', ['href']],
  ['object', ['data']],
  ['script', ['src']],
  ['source', ['src']],
  ['track', ['src']],
  ['use', ['href', 'xlink:href']],
  ['video', ['src', 'poster']],
]);
const SRCSET = new Map([
  ['img', 'srcset'],
  ['source', 'srcset'],
  ['link', 'imagesrcset'],
]);
const NON_RESOURCE_LINK = new Set(['dns-prefetch', 'preconnect']);
const SPACE = /[\t\n\f\r ]/;
const METADATA_LIMIT = 2048;
const MAX_TAG_DEPTH = 256;

export function lineFinder(source: string): (position: number) => number {
  let offset = 0;
  let line = 1;
  return (position) => {
    while (offset < position) {
      const character = source[offset++];
      if (character === '\n' || (character === '\r' && source[offset] !== '\n')) line++;
    }
    return line;
  };
}

function validDescriptors(value: string): boolean {
  let width = false;
  let height = false;
  let density = false;
  for (const descriptor of value.split(/[\t\n\f\r ]+/)) {
    if (!descriptor) continue;
    if (/^\d+w$/.test(descriptor) && parseInt(descriptor, 10) > 0 && !width && !density) {
      width = true;
    } else if (/^\d+h$/.test(descriptor) && parseInt(descriptor, 10) > 0 && !height && !density) {
      height = true;
    } else if (
      /^(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?x$/.test(descriptor) &&
      !width &&
      !height &&
      !density
    ) {
      density = true;
    } else {
      return false;
    }
  }
  return !height || width;
}

function* srcsetUrls(value: string): Generator<string> {
  let index = 0;
  while (index < value.length) {
    const character = value[index];
    if (character === ',' || SPACE.test(character)) {
      index++;
      continue;
    }
    const start = index;
    while (index < value.length && !SPACE.test(value[index])) index++;
    let urlEnd = index;
    while (urlEnd > start && value[urlEnd - 1] === ',') urlEnd--;
    const raw = value.slice(start, urlEnd);
    if (urlEnd < index) {
      yield raw;
      continue;
    }
    const descriptorStart = index;
    let inParens = false;
    while (index < value.length) {
      const descriptor = value[index];
      if (descriptor === '(') inParens = true;
      if (descriptor === ')') inParens = false;
      if (descriptor === ',' && !inParens) break;
      index++;
    }
    if (validDescriptors(value.slice(descriptorStart, index))) yield raw;
  }
}

type FirstText = { open: boolean; found: boolean; text: string };

function openFirst(target: FirstText): void {
  if (!target.found) {
    target.open = true;
    target.found = true;
  }
}

function normalizedText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function parseHtml(
  source: string,
  emit: (occurrence: Occurrence) => void,
  countAnchor: () => void
): { page: Page; base?: Occurrence } {
  const page: Page = { anchors: new Set(), title: '', lang: '', heading: '', noindex: false };
  const title: FirstText = { open: false, found: false, text: '' };
  const heading: FirstText = { open: false, found: false, text: '' };
  let lang = false;
  let base: Occurrence | undefined;
  let depth = 0;
  let suppressedText = 0;
  let templateDepth = 0;
  let foreignDepth = 0;
  let style: { start: number; chunks: string[] } | undefined;
  const lineAt = lineFinder(source);

  const addAnchor = (value: string | undefined) => {
    if (value && !page.anchors.has(value)) {
      countAnchor();
      page.anchors.add(value);
    }
  };

  const parser = new Parser({
    onopentagname() {
      depth++;
      if (depth > MAX_TAG_DEPTH) throw new Error('An HTML page is nested too deeply to scan.');
    },
    onopentag(tag, attrs) {
      if (tag === 'template') {
        if (!templateDepth) addAnchor(attrs.id);
        templateDepth++;
      }
      if (templateDepth) return;
      if (tag === 'svg' || tag === 'math') foreignDepth++;

      const line = lineAt(parser.startIndex);
      const record = (attr: string, raw: string, kind?: 'style') =>
        emit({ line, attr: tag + '[' + attr + ']', raw, ...(kind ? { kind } : {}) });
      addAnchor(attrs.id);
      if (tag === 'a') addAnchor(attrs.name);

      if (!foreignDepth) {
        if (tag === 'html' && !lang) {
          page.lang = attrs.lang?.trim() ?? '';
          lang = true;
        }
        if (tag === 'base' && !base && Object.hasOwn(attrs, 'href')) {
          base = { line, attr: 'base[href]', raw: attrs.href };
        }
        if (tag === 'title') openFirst(title);
        if (tag === 'h1') openFirst(heading);
        if (tag === 'meta') {
          const name = attrs.name?.trim().toLowerCase();
          const property = attrs.property?.trim().toLowerCase() ?? name;
          if (
            name === 'robots' &&
            attrs.content
              ?.toLowerCase()
              .split(/[\t\n\f\r ,]+/)
              .some((word) => word === 'noindex' || word === 'none')
          ) {
            page.noindex = true;
          }
          if (property === 'og:site_name' && !page.siteName) page.siteName = attrs.content?.trim();
        }
      }

      const rel =
        tag === 'link'
          ? (attrs.rel ?? '')
              .trim()
              .toLowerCase()
              .split(/[\t\n\f\r ]+/)
          : [];
      if (
        !foreignDepth &&
        tag === 'link' &&
        rel.includes('canonical') &&
        attrs.href?.trim() &&
        !page.canonical
      ) {
        page.canonical = attrs.href.trim();
      }
      if (tag === 'script' || tag === 'style' || tag === 'textarea') suppressedText++;
      if (tag === 'style' && (!attrs.type || attrs.type.trim().toLowerCase() === 'text/css')) {
        style = { start: parser.endIndex + 1, chunks: [] };
      }

      const resourceLink = rel.length === 0 || rel.some((word) => !NON_RESOURCE_LINK.has(word));
      const isStylesheet = rel.includes('stylesheet');
      const srcIsActive = tag !== 'input' || attrs.type?.trim().toLowerCase() === 'image';
      const srcdoc = tag === 'iframe' && Object.hasOwn(attrs, 'srcdoc');
      if (resourceLink && srcIsActive && !srcdoc) {
        for (const attr of ATTRIBUTES.get(tag) ?? []) {
          if (attr === 'xlink:href' && Object.hasOwn(attrs, 'href')) continue;
          const value = attrs[attr];
          if (value) record(attr, value, isStylesheet && attr === 'href' ? 'style' : undefined);
        }
      }
      const candidates = SRCSET.get(tag);
      if (candidates && attrs[candidates]) {
        for (const url of srcsetUrls(attrs[candidates])) record(candidates, url);
      }

      if (attrs.style) {
        parseCss(attrs.style, (raw, _offset, kind) =>
          emit({ line, attr: 'style ' + kind, raw, css: true })
        );
      }
    },
    ontext(value) {
      if (templateDepth) return;
      if (style) style.chunks.push(value);
      if (title.open && title.text.length < METADATA_LIMIT) {
        title.text += value.slice(0, METADATA_LIMIT - title.text.length);
      }
      if (heading.open && suppressedText === 0 && heading.text.length < METADATA_LIMIT) {
        heading.text += value.slice(0, METADATA_LIMIT - heading.text.length);
      }
    },
    onclosetag(tag) {
      depth--;
      if (templateDepth) {
        if (tag === 'template') templateDepth--;
        return;
      }
      if (tag === 'svg' || tag === 'math') foreignDepth--;
      if (!foreignDepth && tag === 'title') title.open = false;
      if (!foreignDepth && tag === 'h1') heading.open = false;
      if (tag === 'script' || tag === 'style' || tag === 'textarea') suppressedText--;
      if (tag === 'style' && style) {
        const { start, chunks } = style;
        const text = chunks.join('');
        const firstLine = lineAt(start);
        const cssLineAt = lineFinder(text);
        parseCss(text, (raw, offset, kind) =>
          emit({
            line: firstLine + cssLineAt(offset) - 1,
            attr: 'style ' + kind,
            raw,
            css: true,
          })
        );
        style = undefined;
      }
    },
  });
  parser.end(source);
  page.title = normalizedText(title.text);
  page.heading = normalizedText(heading.text);
  return { page, base };
}
