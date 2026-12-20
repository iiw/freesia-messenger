// Server addresses and keys (draft sections "Server Address" and "Keys").

import { parseObject, stringify, obj, isUint, isString, unb64u, b64u, member } from './json.js';

export class KeyError extends Error {
  /** code: 'invalid' | 'newer-version' | 'address' */
  constructor(code, message) { super(message || code); this.name = 'KeyError'; this.code = code; }
}

function canonicalIPv6(text) {
  // Returns the RFC 5952 text form of an IPv6 address, or null.
  if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let head = text, tail = '';
  const dbl = text.indexOf('::');
  if (dbl !== -1) {
    if (text.indexOf('::', dbl + 1) !== -1) return null;
    head = text.slice(0, dbl); tail = text.slice(dbl + 2);
  }
  const parts = (s) => (s === '' ? [] : s.split(':'));
  let h = parts(head), t = parts(tail);
  const expandV4 = (arr) => {
    if (arr.length && arr[arr.length - 1].includes('.')) {
      const v4 = arr.pop();
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
      if (!m) return false;
      const b = m.slice(1).map(Number);
      if (b.some((x) => x > 255)) return false;
      arr.push(((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16));
    }
    return true;
  };
  if (dbl === -1) { if (!expandV4(h)) return null; } else if (!expandV4(t)) return null;
  for (const g of [...h, ...t]) if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
  let groups;
  if (dbl === -1) {
    if (h.length !== 8) return null;
    groups = h;
  } else {
    const fill = 8 - h.length - t.length;
    if (fill < 1) return null;
    groups = [...h, ...Array(fill).fill('0'), ...t];
  }
  const nums = groups.map((g) => parseInt(g, 16));
  // longest run of zero groups, length at least 2, first one on ties
  let best = -1, bestLen = 0;
  for (let k = 0; k < 8;) {
    if (nums[k] !== 0) { k++; continue; }
    let e = k; while (e < 8 && nums[e] === 0) e++;
    if (e - k > bestLen) { best = k; bestLen = e - k; }
    k = e;
  }
  const hexs = nums.map((x) => x.toString(16));
  if (bestLen < 2) return hexs.join(':');
  return hexs.slice(0, best).join(':') + '::' + hexs.slice(best + bestLen).join(':');
}

function isLoopback(host) {
  return host === 'localhost' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '[::1]';
}

/**
 * Checks a server address against the draft's rules. `ws` is accepted only
 * for a loopback host (allowed by the draft for testing). Returns
 * {scheme, host, port, path} or null.
 */
export function parseAddress(address) {
  if (typeof address !== 'string') return null;
  const m = /^(wss|ws):\/\/(\[[^\]/]*\]|[^:/\[\]]+)(?::([0-9]+))?(\/[A-Za-z0-9\-._~]+)$/.exec(address);
  if (!m) return null;
  const [, scheme, host, port, path] = m;
  if (host.startsWith('[')) {
    const c = canonicalIPv6(host.slice(1, -1));
    if (c === null || c !== host.slice(1, -1)) return null;
  } else if (/^[0-9.]+$/.test(host)) {
    const p = host.split('.');
    if (p.length !== 4) return null;
    for (const x of p) if (!/^(0|[1-9][0-9]{0,2})$/.test(x) || Number(x) > 255) return null;
  } else {
    // a DNS name in lower case, internationalised names as A-labels
    if (host.length > 253) return null;
    for (const label of host.split('.')) {
      if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
    }
  }
  if (port !== undefined) {
    if (!/^[1-9][0-9]*$/.test(port) || Number(port) > 65535) return null;
  }
  if (scheme === 'ws' && !isLoopback(host)) return null;
  return { scheme, host, port: port === undefined ? null : Number(port), path };
}

export function isValidAddress(address) { return parseAddress(address) !== null; }

/** The form two addresses are compared in: a port of 443 removed. */
export function serverId(address) {
  return address.replace(/^(wss?:\/\/(?:\[[^\]]*\]|[^:/]+)):443\//, '$1/');
}

export function sameServer(a, b) { return serverId(a) === serverId(b); }

const SECRET_LEN = { account: 64, chat: 32, group: 32 };

/**
 * Parses a key text (a string or UTF-8 bytes). Returns
 * {kind, server, secret, title?, replaces?}; throws KeyError.
 * Leading and trailing white space, such as a line feed added by a
 * clipboard, is removed before parsing.
 */
export function parseKey(text) {
  const src = typeof text === 'string' ? text.trim() : text;
  const o = parseObject(src);
  if (o === null) throw new KeyError('invalid', 'not a key');
  if (member(o, 'freesia') !== 1 || !isUint(member(o, 'freesia'))) throw new KeyError('invalid', 'not a Freesia key');
  const kind = member(o, 'kind');
  if (!isString(kind)) throw new KeyError('invalid', 'key without kind');
  if (!Object.hasOwn(SECRET_LEN, kind)) throw new KeyError('newer-version', 'a newer version of Freesia is needed for this key');
  const server = member(o, 'server');
  if (!isString(server) || !isValidAddress(server)) throw new KeyError('address', 'the key holds an invalid server address');
  const secret = unb64u(member(o, 'secret'), SECRET_LEN[kind]);
  if (secret === null) throw new KeyError('invalid', 'invalid secret');
  const key = { kind, server, secret };
  if (kind === 'group') {
    const title = member(o, 'title');
    if (!isString(title)) throw new KeyError('invalid', 'group key without title');
    key.title = title;
  }
  if (kind === 'chat' && Object.hasOwn(o, 'replaces')) {
    const r = unb64u(member(o, 'replaces'), 32);
    if (r === null) throw new KeyError('invalid', 'invalid replaces');
    key.replaces = r;
  }
  return key;
}

/** Writes a key text in the draft's member order. */
export function keyText({ kind, server, secret, title, replaces }) {
  return stringify(obj({
    freesia: 1,
    kind,
    server,
    secret: b64u(secret),
    title: kind === 'group' ? title : undefined,
    replaces: kind === 'chat' && replaces ? b64u(replaces) : undefined,
  }));
}
