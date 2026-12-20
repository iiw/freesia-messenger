// Strict I-JSON parsing, compact serialisation and strict base64url.
//
// The draft, section "Data Encoding", makes every JSON text of the
// protocol an I-JSON message (RFC 7493) and asks receivers to check this
// themselves, because JSON.parse accepts duplicate member names, unpaired
// surrogates and noncharacters. This module has its own parser for that.
//
// Parsed objects have a null prototype, so a member named "__proto__" is
// an ordinary member. Numbers that are protocol integers (digits only,
// 0 to 2^53-1) become JS numbers; every other number becomes a JsonNumber
// that keeps its exact text, so that unknown members can be written back
// unchanged and are never taken for integers.

export const MAX_DEPTH = 32;

class JsonError extends Error {
  constructor(message) { super(message); this.name = 'JsonError'; }
}

/** A JSON number that is not a protocol integer, kept as its exact text. */
export class JsonNumber {
  constructor(text) { this.text = text; Object.freeze(this); }
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

export function utf8(s) { return utf8Encoder.encode(s); }

/** Decodes UTF-8 strictly; returns null for invalid input. */
export function fromUtf8(bytes) {
  try { return utf8Decoder.decode(bytes); } catch { return null; }
}

function isNonCharacter(cp) {
  return (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe;
}

/**
 * Parses a JSON text (a string or UTF-8 bytes) strictly as I-JSON.
 * Throws JsonError on anything the draft calls invalid.
 */
export function parse(input) {
  let text = input;
  if (typeof input !== 'string') {
    text = fromUtf8(input);
    if (text === null) throw new JsonError('invalid UTF-8');
  }
  let i = 0;
  const n = text.length;

  const fail = (what) => { throw new JsonError(`${what} at ${i}`); };
  const ws = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++; else break;
    }
  };

  const parseString = () => {
    // text[i] is the opening quotation mark
    i++;
    let out = '';
    let start = i;
    for (;;) {
      if (i >= n) fail('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 0x22) { out += text.slice(start, i); i++; break; }
      if (c < 0x20) fail('control character in string');
      if (c === 0x5c) {
        out += text.slice(start, i);
        i++;
        if (i >= n) fail('bad escape');
        const e = text[i++];
        switch (e) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const h = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('bad \\u escape');
            i += 4;
            out += String.fromCharCode(parseInt(h, 16));
            break;
          }
          default: fail('bad escape');
        }
        start = i;
        continue;
      }
      i++;
    }
    // Check surrogates and noncharacters over the decoded value, so that
    // escaped and literal forms are treated alike.
    for (let k = 0; k < out.length; k++) {
      const c = out.charCodeAt(k);
      let cp = c;
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = out.charCodeAt(k + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) fail('unpaired surrogate');
        cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        k++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        fail('unpaired surrogate');
      }
      if (isNonCharacter(cp)) fail('noncharacter');
    }
    return out;
  };

  const numberRe = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const parseNumber = () => {
    numberRe.lastIndex = i;
    const m = numberRe.exec(text);
    if (!m || m[0].length === 0) fail('bad number');
    i += m[0].length;
    const t = m[0];
    if (/^(?:0|[1-9][0-9]*)$/.test(t)) {
      if (t.length < 16 || (t.length === 16 && t <= '9007199254740991')) return Number(t);
    }
    return new JsonNumber(t);
  };

  const parseValue = (depth) => {
    ws();
    if (i >= n) fail('unexpected end');
    const c = text[i];
    if (c === '{') {
      if (depth + 1 > MAX_DEPTH) fail('nesting too deep');
      i++;
      const obj = Object.create(null);
      ws();
      if (text[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected member name');
        const k = parseString();
        if (Object.hasOwn(obj, k)) fail('duplicate member name');
        ws();
        if (text[i] !== ':') fail('expected colon');
        i++;
        obj[k] = parseValue(depth + 1);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        fail('expected , or }');
      }
    }
    if (c === '[') {
      if (depth + 1 > MAX_DEPTH) fail('nesting too deep');
      i++;
      const arr = [];
      ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(parseValue(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        fail('expected , or ]');
      }
    }
    if (c === '"') return parseString();
    if (c === 't') { if (text.startsWith('true', i)) { i += 4; return true; } fail('bad literal'); }
    if (c === 'f') { if (text.startsWith('false', i)) { i += 5; return false; } fail('bad literal'); }
    if (c === 'n') { if (text.startsWith('null', i)) { i += 4; return null; } fail('bad literal'); }
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    fail('unexpected character');
  };

  const value = parseValue(0);
  ws();
  if (i !== n) fail('trailing data');
  return value;
}

/** Parses and returns the value, or null when the text is invalid. */
export function tryParse(input) {
  try { return parse(input); } catch { return null; }
}

/** Parses a JSON text that must be an object; returns null otherwise. */
export function parseObject(input) {
  const v = tryParse(input);
  return isObject(v) ? v : null;
}

/**
 * A text without what I-JSON forbids (noncharacters, half a surrogate
 * pair): each becomes U+FFFD. A message with one would be refused by every
 * reader, the sender's own devices included.
 */
export const cleanText = (s) => s.replace(/[\p{Surrogate}\p{Noncharacter_Code_Point}]/gu, '\ufffd');

/**
 * Serialises compactly: no white space, members in insertion order, only
 * the escapes JSON requires (the form of JSON.stringify for strings), with
 * cleanText() on every string.
 * Handles JsonNumber and null-prototype objects.
 */
export function stringify(value) {
  if (value === null) return 'null';
  if (value instanceof JsonNumber) return value.text;
  switch (typeof value) {
    case 'string': return JSON.stringify(cleanText(value));
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new JsonError('non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map(stringify).join(',') + ']';
      const parts = [];
      for (const k of Object.keys(value)) {
        if (value[k] === undefined) continue;
        parts.push(JSON.stringify(k) + ':' + stringify(value[k]));
      }
      return '{' + parts.join(',') + '}';
    }
    default: throw new JsonError('cannot serialise ' + typeof value);
  }
}

/** Builds a null-prototype object with the members of `obj`. */
export function obj(fields) {
  const o = Object.create(null);
  for (const k of Object.keys(fields)) if (fields[k] !== undefined) o[k] = fields[k];
  return o;
}

/**
 * Returns a copy of `source` with the members named in `order` first, in
 * that order, followed by all other members in their original order.
 */
export function ordered(source, order) {
  const o = Object.create(null);
  for (const k of order) if (Object.hasOwn(source, k) && source[k] !== undefined) o[k] = source[k];
  for (const k of Object.keys(source)) if (!Object.hasOwn(o, k) && source[k] !== undefined) o[k] = source[k];
  return o;
}

/** Deep copy of a parsed JSON value (objects keep a null prototype). */
export function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v !== null && typeof v === 'object' && !(v instanceof JsonNumber)) {
    const o = Object.create(null);
    for (const k of Object.keys(v)) o[k] = clone(v[k]);
    return o;
  }
  return v;
}

// ---- type checks used by every reader --------------------------------

export function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof JsonNumber);
}

/** A protocol integer: digits only, 0 to 2^53-1. */
export function isUint(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function isString(v) { return typeof v === 'string'; }
export function isBool(v) { return typeof v === 'boolean'; }

/** Returns the member if the object has it as an own member. */
export function member(o, k) { return Object.hasOwn(o, k) ? o[k] : undefined; }

// ---- base64url -------------------------------------------------------

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const DECODE = new Int16Array(128).fill(-1);
for (let k = 0; k < 64; k++) DECODE[ALPHA.charCodeAt(k)] = k;

/** base64url without padding. */
export function b64u(bytes) {
  let out = '';
  let k = 0;
  for (; k + 3 <= bytes.length; k += 3) {
    const x = (bytes[k] << 16) | (bytes[k + 1] << 8) | bytes[k + 2];
    out += ALPHA[x >> 18] + ALPHA[(x >> 12) & 63] + ALPHA[(x >> 6) & 63] + ALPHA[x & 63];
  }
  const rest = bytes.length - k;
  if (rest === 1) {
    const x = bytes[k] << 16;
    out += ALPHA[x >> 18] + ALPHA[(x >> 12) & 63];
  } else if (rest === 2) {
    const x = (bytes[k] << 16) | (bytes[k + 1] << 8);
    out += ALPHA[x >> 18] + ALPHA[(x >> 12) & 63] + ALPHA[(x >> 6) & 63];
  }
  return out;
}

/**
 * Strict base64url decoding: rejects characters outside the alphabet
 * (padding and white space included), an impossible length, non-zero
 * unused bits and, when `length` is given, any other decoded length.
 * Returns a Uint8Array or null.
 */
export function unb64u(s, length) {
  if (typeof s !== 'string') return null;
  const n = s.length;
  if (n % 4 === 1) return null;
  const outLen = Math.floor((n * 3) / 4);
  if (length !== undefined && outLen !== length) return null;
  const out = new Uint8Array(outLen);
  let o = 0;
  let k = 0;
  const val = (c) => (c < 128 ? DECODE[c] : -1);
  for (; k + 4 <= n; k += 4) {
    const a = val(s.charCodeAt(k)), b = val(s.charCodeAt(k + 1));
    const c = val(s.charCodeAt(k + 2)), d = val(s.charCodeAt(k + 3));
    if ((a | b | c | d) < 0) return null;
    const x = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = x >> 16; out[o++] = (x >> 8) & 255; out[o++] = x & 255;
  }
  const rest = n - k;
  if (rest === 2) {
    const a = val(s.charCodeAt(k)), b = val(s.charCodeAt(k + 1));
    if ((a | b) < 0 || (b & 15) !== 0) return null;
    out[o++] = (a << 2) | (b >> 4);
  } else if (rest === 3) {
    const a = val(s.charCodeAt(k)), b = val(s.charCodeAt(k + 1)), c = val(s.charCodeAt(k + 2));
    if ((a | b | c) < 0 || (c & 3) !== 0) return null;
    out[o++] = (a << 2) | (b >> 4);
    out[o++] = ((b & 15) << 4) | (c >> 2);
  }
  return out;
}

/** True if `s` is a valid base64url value of exactly `length` bytes. */
export function isB64u(s, length) { return unb64u(s, length) !== null; }

// ---- small byte helpers ----------------------------------------------

export function concat(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false;
  return true;
}

export function hex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function unhex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let k = 0; k < out.length; k++) out[k] = parseInt(s.substr(k * 2, 2), 16);
  return out;
}
