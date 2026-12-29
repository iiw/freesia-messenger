// Received file names and media types (draft "Client Requirements").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeFileName, sniffMedia } from '../js/files.js';

test('a received file name becomes a plain name a file system accepts', () => {
  // cut to 255 bytes, it still ends on no dot or space (review 18)
  for (const name of ['a'.repeat(254) + ' ' + 'äb', 'a'.repeat(254) + '.' + 'ä'.repeat(20)]) {
    const cut = safeFileName(name);
    assert.ok(new TextEncoder().encode(cut).length <= 255 && !/[. ]$/.test(cut), JSON.stringify(cut.slice(-3)));
  }
  assert.equal(safeFileName('photo.jpg'), 'photo.jpg');
  assert.equal(safeFileName('../../etc/passwd'), '_._.._etc_passwd');
  assert.equal(safeFileName('C:\\Windows\\x.exe'), 'C__Windows_x.exe');
  assert.equal(safeFileName('a:b'), 'a_b');
  assert.equal(safeFileName('\u200e.zshenv'), '_zshenv');
  assert.equal(safeFileName('..'), 'file');
  assert.equal(safeFileName('.'), 'file');
  assert.equal(safeFileName(''), 'file');
  assert.equal(safeFileName(undefined), 'file');
  assert.equal(safeFileName('CON'), '_CON');
  assert.equal(safeFileName('nul.txt'), '_nul.txt');
  assert.equal(safeFileName('name. . '), 'name');
  assert.equal(safeFileName('a\u0000b\u001fc\u007f'), 'abc');
  // a right-to-left override that would show "exe.txt" as "txt.exe"
  assert.equal(safeFileName('invoice\u202Etxt.exe'), 'invoicetxt.exe');
  assert.equal(safeFileName('a\u200Bb\u2066c'), 'abc');
  const long = 'x'.repeat(300) + '.pdf';
  const s = safeFileName(long);
  assert.ok(new TextEncoder().encode(s).length <= 255);
  assert.ok(s.endsWith('.pdf'));
  assert.equal(safeFileName('я'.repeat(200)).length, 127);
});

test('media types come from the first bytes, never SVG or HTML', () => {
  const b = (...x) => Uint8Array.from(x);
  const ascii = (s) => new TextEncoder().encode(s);
  assert.equal(sniffMedia(b(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(sniffMedia(b(0x89, ...ascii('PNG\r\n\x1a\n'))), 'image/png');
  assert.equal(sniffMedia(ascii('GIF89a')), 'image/gif');
  assert.equal(sniffMedia(ascii('RIFF\0\0\0\0WEBP')), 'image/webp');
  assert.equal(sniffMedia(ascii('\0\0\0\x18ftypheic')), 'image/heic');
  assert.equal(sniffMedia(ascii('\0\0\0\x18ftypisom')), 'video/mp4');
  assert.equal(sniffMedia(ascii('\0\0\0\x1cftypM4A ')), 'audio/x-m4a');
  assert.equal(sniffMedia(ascii('RIFF\0\0\0\0WAVE')), 'audio/wav');
  assert.equal(sniffMedia(ascii('RIFF\0\0\0\0AVI ')), null);
  assert.equal(sniffMedia(ascii('OggS')), 'audio/ogg');
  assert.equal(sniffMedia(ascii('fLaC')), 'audio/flac');
  assert.equal(sniffMedia(ascii('ID3\x04')), 'audio/mpeg');
  for (const second of [0xfb, 0xfa, 0xf3, 0xf2, 0xe3]) assert.equal(sniffMedia(b(0xff, second)), 'audio/mpeg');
  for (const second of [0xf1, 0xf9]) assert.equal(sniffMedia(b(0xff, second)), 'audio/aac');
  // a text file in UTF-16 starts with FF FE
  assert.equal(sniffMedia(b(0xff, 0xfe, 0x3c, 0x00)), null);
  assert.equal(sniffMedia(ascii('<svg xmlns="http://www.w3.org/2000/svg">')), null);
  assert.equal(sniffMedia(ascii('<!DOCTYPE html>')), null);
  assert.equal(sniffMedia(b()), null);
});
