/** Extract static URLs without evaluating selectors, declarations, or scripts. */
const SPACE = /[\t\n\f\r ]/;
const NEWLINE = /[\n\f\r]/;
const HEX = /[0-9a-f]/i;
const NAME = /[a-z0-9_\-\u0080-\uffff]/i;
const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;

type Token = { value: string; end: number; valid: boolean };
type CssReference = (value: string, offset: number, kind: 'url()' | '@import') => void;

function skipNewline(source: string, index: number): number {
  return source[index] === '\r' && source[index + 1] === '\n' ? index + 2 : index + 1;
}

function escape(source: string, start: number): Token {
  let end = start + 1;
  const first = source[end];
  if (!first) return { value: '', end, valid: false };
  if (NEWLINE.test(first)) return { value: '', end: skipNewline(source, end), valid: false };
  if (!HEX.test(first)) return { value: first, end: end + 1, valid: true };

  while (end <= start + 6 && end < source.length && HEX.test(source[end])) end++;
  const point = parseInt(source.slice(start + 1, end), 16);
  const value =
    point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
      ? '\ufffd'
      : String.fromCodePoint(point);
  if (end < source.length && SPACE.test(source[end])) end = skipNewline(source, end);
  return { value, end, valid: true };
}

function readName(source: string, start: number): Token {
  let value = '';
  let end = start;
  while (end < source.length) {
    const character = source[end];
    if (NAME.test(character)) {
      value += character;
      end++;
    } else if (character === '\\') {
      const escaped = escape(source, end);
      if (!escaped.valid) break;
      value += escaped.value;
      end = escaped.end;
    } else {
      break;
    }
  }
  return { value, end, valid: end > start };
}

function skipSpace(source: string, index: number): number {
  while (index < source.length && SPACE.test(source[index])) index++;
  return index;
}

function skipComment(source: string, start: number): number {
  const end = source.indexOf('*/', start + 2);
  return end === -1 ? source.length : end + 2;
}

function skipTrivia(source: string, index: number): number {
  for (;;) {
    index = skipSpace(source, index);
    if (!source.startsWith('/*', index)) return index;
    index = skipComment(source, index);
  }
}

function quoted(source: string, start: number): Token {
  const quote = source[start];
  let value = '';
  let end = start + 1;
  while (end < source.length) {
    const character = source[end];
    if (character === quote) return { value, end: end + 1, valid: true };
    if (NEWLINE.test(character)) break;
    if (character === '\\') {
      const escaped = escape(source, end);
      value += escaped.value;
      end = escaped.end;
    } else {
      value += character;
      end++;
    }
  }
  return { value, end, valid: false };
}

function badUrlEnd(source: string, index: number): number {
  while (index < source.length) {
    if (source[index] === ')') return index + 1;
    index = source[index] === '\\' ? escape(source, index).end : index + 1;
  }
  return index;
}

function urlValue(source: string, start: number): Token {
  let end = skipSpace(source, start);
  if (source[end] === '"' || source[end] === "'") {
    const string = quoted(source, end);
    end = skipTrivia(source, string.end);
    if (string.valid && source[end] === ')') return { ...string, end: end + 1 };
    return { value: '', end: badUrlEnd(source, end), valid: false };
  }

  let value = '';
  while (end < source.length) {
    const character = source[end];
    if (character === ')') return { value, end: end + 1, valid: true };
    if (SPACE.test(character)) {
      end = skipSpace(source, end);
      if (source[end] === ')') return { value, end: end + 1, valid: true };
      break;
    }
    if (character === '\\') {
      const escaped = escape(source, end);
      if (!escaped.valid) break;
      value += escaped.value;
      end = escaped.end;
    } else if (
      character === '"' ||
      character === "'" ||
      character === '(' ||
      CONTROL.test(character)
    ) {
      break;
    } else {
      value += character;
      end++;
    }
  }
  return { value: '', end: badUrlEnd(source, end), valid: false };
}

export function parseCss(source: string, emit: CssReference): void {
  let index = 0;
  let namespace = false;
  while (index < source.length) {
    const character = source[index];
    if (source.startsWith('/*', index)) {
      index = skipComment(source, index);
      continue;
    }
    if (character === '"' || character === "'") {
      index = quoted(source, index).end;
      continue;
    }
    if (character === ';' || character === '{') namespace = false;

    const atRule = character === '@';
    const nameStart = atRule ? index + 1 : index;
    const first = source[nameStart];
    if (first && (NAME.test(first) || first === '\\')) {
      const start = index;
      const name = readName(source, nameStart);
      const lowerName = name.value.toLowerCase();
      index = Math.max(index + 1, name.end);
      if (atRule && lowerName === 'namespace') namespace = true;
      if (atRule && lowerName === 'import' && !namespace) {
        index = skipTrivia(source, index);
        if (source[index] === '"' || source[index] === "'") {
          const token = quoted(source, index);
          if (token.valid) emit(token.value, start, '@import');
          index = token.end;
        }
      } else if (!atRule && lowerName === 'url' && source[index] === '(') {
        const token = urlValue(source, index + 1);
        if (token.valid && !namespace) emit(token.value, start, 'url()');
        index = token.end;
      }
    } else {
      index++;
    }
  }
}
