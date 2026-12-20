// The strict I-JSON parser, the serialiser, base64url, addresses and keys.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, tryParse, stringify, JsonNumber, isUint, unb64u, b64u, utf8, obj, MAX_DEPTH } from '../js/json.js';
import { parseAddress, isValidAddress, sameServer, parseKey, keyText, KeyError } from '../js/keys.js';

const bad = (t, why) => assert.equal(tryParse(t), null, why + ': ' + t);

test('I-JSON: duplicate member names are rejected, escaped or not', () => {
  bad('{"a":1,"a":2}', 'duplicate');
  bad('{"a":1,"\\u0061":2}', 'duplicate after unescaping');
  bad('{"x":{"b":1,"b":1}}', 'nested duplicate');
  assert.deepEqual(Object.keys(parse('{"a":1,"b":{"a":2}}')), ['a', 'b']);
});

test('I-JSON: unpaired surrogates and noncharacters are rejected, escaped or not', () => {
  bad('"\\ud800"', 'lone high surrogate');
  bad('"\\udc00"', 'lone low surrogate');
  bad('"\\ud800x"', 'high surrogate followed by text');
  bad('"\\udc00\\ud800"', 'reversed pair');
  bad('"\ud800"', 'literal lone surrogate in a JS string');
  bad('"\\ufdd0"', 'noncharacter U+FDD0');
  bad('"\\uffff"', 'noncharacter U+FFFF');
  bad('"\\ufffe"', 'noncharacter U+FFFE');
  bad('"\\ud83f\\udffe"', 'noncharacter U+1FFFE as an escaped pair');
  bad('"﷯"', 'literal noncharacter');
  bad(utf8('"\u{10FFFF}"'), 'U+10FFFF as UTF-8 bytes');
  assert.equal(parse('"\\ud83d\\ude00"'), '\u{1F600}', 'an escaped pair is one character');
  assert.equal(parse('"\u{1F600}"'), '\u{1F600}');
  assert.equal(parse('"\\uFFFD"'), '�', 'U+FFFD is allowed');
});

test('I-JSON: invalid UTF-8 and a byte order mark are rejected', () => {
  bad(Uint8Array.of(0x22, 0xc3, 0x28, 0x22), 'invalid UTF-8');
  bad(Uint8Array.of(0x22, 0xed, 0xa0, 0x80, 0x22), 'a surrogate encoded in UTF-8');
  bad(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d), 'BOM');
  assert.deepEqual(Object.keys(parse(Uint8Array.of(0x7b, 0x7d))), []);
});

test('I-JSON: nesting deeper than 32 levels is rejected', () => {
  const nest = (n) => '['.repeat(n) + ']'.repeat(n);
  assert.ok(tryParse(nest(MAX_DEPTH)) !== null, '32 levels');
  bad(nest(MAX_DEPTH + 1), '33 levels');
  const objs = (n) => '{"a":'.repeat(n - 1) + '{}' + '}'.repeat(n - 1);
  assert.ok(tryParse(objs(32)) !== null);
  bad(objs(33), '33 object levels');
});

test('JSON grammar: what JSON forbids is rejected', () => {
  for (const t of ['', ' ', '{', '{"a"}', '{"a":1,}', '[1,]', '01', '+1', '1.', '.5', '1e', 'tru', 'nul',
    '"a', "'a'", '{"a":1} x', '"\t"', '"\\x"', '"\\u12"', 'NaN', 'Infinity', '[1 2]']) bad(t, 'grammar');
  assert.deepEqual(parse(' [ 1 , 2 ] '), [1, 2], 'white space between tokens is allowed');
});

test('integers: digits only, 0 to 2^53-1; other numbers are kept as text', () => {
  assert.equal(parse('0'), 0);
  assert.equal(parse('9007199254740991'), 9007199254740991);
  for (const t of ['9007199254740992', '1.0', '1e2', '-1', '-0', '0.5', '12345678901234567890']) {
    const v = parse(t);
    assert.ok(v instanceof JsonNumber, t);
    assert.equal(isUint(v), false, t);
    assert.equal(stringify(v), t, 'written back unchanged');
  }
  assert.equal(isUint(5), true);
});

test('__proto__ is an ordinary member', () => {
  const o = parse('{"__proto__":{"x":1},"a":2}');
  assert.equal(Object.getPrototypeOf(o), null);
  assert.ok(Object.hasOwn(o, '__proto__'));
  assert.equal(stringify(o), '{"__proto__":{"x":1},"a":2}');
});

test('serialisation: compact, member order kept, only required escapes', () => {
  const o = obj({ b: 'x"\\\n\u0001\u007f é😀', a: [true, false, null, 1] });
  assert.equal(stringify(o), '{"b":"x\\"\\\\\\n\\u0001\u007f é😀","a":[true,false,null,1]}');
  assert.equal(stringify(parse(stringify(o))), stringify(o));
});

test('base64url is strict', () => {
  assert.equal(b64u(new Uint8Array([0xfb, 0xff])), '-_8');
  assert.deepEqual([...unb64u('-_8')], [0xfb, 0xff]);
  for (const v of ['-_8=', '-_9', '+/8', '-_ 8', 'A', 'AAAAA', 'éAA', '']) {
    if (v === '') { assert.deepEqual([...unb64u(v, 0)], []); continue; }
    assert.equal(unb64u(v, 2), null, v);
  }
  for (let n = 0; n < 40; n++) {
    const bytes = new Uint8Array(n).map((_, i) => (i * 37 + n) & 255);
    assert.deepEqual([...unb64u(b64u(bytes), n)], [...bytes]);
  }
});

test('server addresses', () => {
  const ok = ['wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR', 'wss://example.org:8443/a', 'wss://1.2.3.4/x',
    'wss://[2001:db8::1]/x', 'wss://xn--bcher-kva.example/x', 'ws://127.0.0.1:8080/x', 'ws://[::1]/x', 'ws://localhost:1/x'];
  for (const a of ok) assert.ok(isValidAddress(a), a);
  const no = ['https://example.org/x', 'WSS://example.org/x', 'wss://Example.org/x', 'wss://example.org',
    'wss://example.org/', 'wss://example.org/a/b', 'wss://example.org/a?b', 'wss://example.org/a#b',
    'wss://u@example.org/a', 'wss://example.org:0443/a', 'wss://example.org:65536/a', 'wss://[2001:DB8::1]/x',
    'wss://[2001:db8:0:0:0:0:0:1]/x', 'wss://01.2.3.4/x', 'ws://example.org/x', 'wss://bücher.example/x',
    'wss://example.org/a%20b', 'wss://exa_mple.org/x'];
  for (const a of no) assert.equal(isValidAddress(a), false, a);
  assert.ok(sameServer('wss://example.org:443/x', 'wss://example.org/x'));
  assert.ok(!sameServer('wss://example.org:8443/x', 'wss://example.org/x'));
  assert.deepEqual(parseAddress('wss://example.org:8443/abc'), { scheme: 'wss', host: 'example.org', port: 8443, path: '/abc' });
});

test('keys: the figures of the draft parse and are written back identically', () => {
  const texts = [
    '{"freesia":1,"kind":"account","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-Pw"}',
    '{"freesia":1,"kind":"chat","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}',
    '{"freesia":1,"kind":"group","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8","title":"Family"}',
  ];
  for (const t of texts) assert.equal(keyText(parseKey(t)), t);
  assert.equal(parseKey(texts[0]).secret.length, 64);
  assert.equal(parseKey('\n' + texts[1] + '\n').kind, 'chat', 'white space around the text is removed');
});

test('keys: invalid keys are refused', () => {
  const code = (t) => { try { parseKey(t); return 'ok'; } catch (e) { assert.ok(e instanceof KeyError); return e.code; } };
  const s32 = 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8';
  const srv = 'wss://example.org/x';
  assert.equal(code(`{"freesia":1,"kind":"future","server":"${srv}","secret":"${s32}"}`), 'newer-version');
  assert.equal(code(`{"freesia":2,"kind":"chat","server":"${srv}","secret":"${s32}"}`), 'invalid');
  assert.equal(code(`{"freesia":1,"kind":"account","server":"${srv}","secret":"${s32}"}`), 'invalid', '32-byte account secret');
  assert.equal(code(`{"freesia":1,"kind":"chat","server":"http://example.org/x","secret":"${s32}"}`), 'address');
  assert.equal(code(`{"freesia":1,"kind":"group","server":"${srv}","secret":"${s32}"}`), 'invalid', 'group without title');
  assert.equal(code(`{"freesia":1,"kind":"chat","server":"${srv}","secret":"${s32}","kind":"chat"}`), 'invalid', 'duplicate');
  assert.equal(code(`{"freesia":1,"kind":"chat","server":"${srv}","secret":"${s32}","extra":[1.5]}`), 'ok', 'unknown members are ignored');
  assert.equal(code(`{"freesia":1,"kind":"chat","server":"${srv}","secret":"${s32}","replaces":"${s32}"}`), 'ok');
  assert.equal(code(`{"freesia":1,"kind":"chat","server":"${srv}","secret":"${s32}","replaces":"x"}`), 'invalid');
});
