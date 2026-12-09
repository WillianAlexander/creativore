import crypto from 'node:crypto';
import { AgentError } from '../errors.js';

function invalid(path: string, reason: string): never {
  throw new AgentError('MANIFEST_INVALID', `${path || '/'}: ${reason}`);
}

function pointer(parent: string, key: string | number): string {
  return `${parent}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

export function parseIJson(text: string, _opts?: unknown): unknown {
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let index = 0;
  const whitespace = (): void => { while (/[\x20\t\r\n]/.test(input[index] ?? '\0') && index < input.length) index += 1; };
  const fail = (at: string, reason = 'invalid JSON'): never => invalid(at, reason);
  const validUnicode = (value: string, at: string): void => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xDC00 && next <= 0xDFFF)) fail(at, 'lone surrogate');
        i += 1;
      } else if (code >= 0xDC00 && code <= 0xDFFF) fail(at, 'lone surrogate');
    }
  };
  const string = (at: string): string => {
    const start = index++;
    while (index < input.length) {
      const char = input[index++]!;
      if (char === '"') {
        let value: string;
        try { value = JSON.parse(input.slice(start, index)) as string; } catch { return fail(at); }
        validUnicode(value, at);
        return value;
      }
      if (char === '\\') index += 1;
      else if (char.charCodeAt(0) < 0x20) return fail(at);
    }
    return fail(at);
  };
  const value = (at: string): unknown => {
    whitespace();
    const char = input[index];
    if (char === '"') return string(at);
    if (char === '{') {
      index += 1;
      const object: Record<string, unknown> = {};
      const keys = new Set<string>();
      whitespace();
      if (input[index] === '}') { index += 1; return object; }
      for (;;) {
        whitespace();
        if (input[index] !== '"') return fail(at);
        const key = string(at);
        const keyPath = pointer(at, key);
        if (keys.has(key)) return fail(keyPath, 'duplicate key');
        keys.add(key);
        whitespace();
        if (input[index++] !== ':') return fail(keyPath);
        Object.defineProperty(object, key, { value: value(keyPath), enumerable: true, configurable: true, writable: true });
        whitespace();
        if (input[index] === '}') { index += 1; return object; }
        if (input[index++] !== ',') return fail(at);
      }
    }
    if (char === '[') {
      index += 1;
      const array: unknown[] = [];
      whitespace();
      if (input[index] === ']') { index += 1; return array; }
      for (;;) {
        array.push(value(pointer(at, array.length)));
        whitespace();
        if (input[index] === ']') { index += 1; return array; }
        if (input[index++] !== ',') return fail(at);
      }
    }
    for (const [literal, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (input.startsWith(literal, index)) { index += literal.length; return result; }
    }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(index));
    if (match) {
      index += match[0].length;
      const number = Number(match[0]);
      if (!Number.isFinite(number)) return fail(at, 'number is not finite');
      if (/^-?(?:0|[1-9]\d*)$/.test(match[0]) && !Number.isSafeInteger(number)) return fail(at, 'integer is outside the safe range');
      return number;
    }
    return fail(at);
  };
  try {
    const parsed = value('');
    whitespace();
    if (index !== input.length) return fail('', 'trailing garbage');
    return parsed;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    return fail('');
  }
}

function checkString(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) throw new TypeError('lone surrogate');
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) throw new TypeError('lone surrogate');
  }
}

export function canonicalize(value: unknown): string {
  const seen = new Set<object>();
  const visit = (item: unknown): string => {
    if (item === null) return 'null';
    if (typeof item === 'string') { checkString(item); return JSON.stringify(item); }
    if (typeof item === 'boolean') return item ? 'true' : 'false';
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('non-finite number');
      return JSON.stringify(item);
    }
    if (typeof item !== 'object') throw new TypeError(`unsupported JSON value: ${typeof item}`);
    if (seen.has(item)) throw new TypeError('cyclic value');
    seen.add(item);
    let result: string;
    if (Array.isArray(item)) result = `[${item.map(visit).join(',')}]`;
    else {
      const object = item as Record<string, unknown>;
      const keys = Object.keys(object).sort();
      for (const key of keys) checkString(key);
      result = `{${keys.map(key => `${JSON.stringify(key)}:${visit(object[key])}`).join(',')}}`;
    }
    seen.delete(item);
    return result;
  };
  return visit(value);
}

export function canonicalSha256(value: unknown): string {
  return crypto.createHash('sha256').update(Buffer.from(canonicalize(value), 'utf8')).digest('hex');
}
