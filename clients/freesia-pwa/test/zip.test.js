// The ZIP writer and reader of history exports with files (js/zip.js).
// Python's zipfile and Info-ZIP's unzip read what writeZip writes, ZIP64
// included (checked by hand; tools/interop checks the console client's
// archive/zip both ways).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, crcOf, writeZip, readZip, entryBlob, isZip } from '../js/zip.js';

const enc = new TextEncoder();

test('crc32 of the check string', () => {
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  // in parts, as crcOf reads a Blob
  assert.equal(crc32(enc.encode('6789'), crc32(enc.encode('12345'))), 0xcbf43926);
});

for (const zip64 of [false, true]) {
  test(`stored entries come back as written${zip64 ? ', with ZIP64 records' : ''}`, async () => {
    const big = new Uint8Array(300000).map((_, i) => (i * 31) & 255);
    const files = [
      { name: 'history.json', data: enc.encode('{"x":1}'), time: Date.UTC(2026, 0, 2, 3, 4, 6) },
      { name: 'files/7-фото.jpg', data: new Blob([big]), time: 0 },
      { name: 'files/8-empty', data: new Uint8Array(0) },
    ];
    const blob = await writeZip(files, { zip64 });
    assert.ok(await isZip(blob));
    const { entries } = await readZip(blob);
    assert.deepEqual(entries.map((e) => [e.name, e.usize, e.method]), [['history.json', 7, 0], ['files/7-фото.jpg', 300000, 0], ['files/8-empty', 0, 0]]);
    for (const [i, e] of entries.entries()) {
      const data = await entryBlob(blob, e);
      const want = files[i].data instanceof Blob ? new Uint8Array(await files[i].data.arrayBuffer()) : files[i].data;
      assert.deepEqual(new Uint8Array(await data.arrayBuffer()), want);
      assert.equal(await crcOf(data), e.crc);
    }
  });
}

test('what is not a ZIP, or a damaged one, is refused', async () => {
  assert.equal(await isZip(new Blob(['{"format":1}'])), false);
  await assert.rejects(readZip(new Blob(['PK\x03\x04 and nothing else'])), { code: 'format' });
  const blob = await writeZip([{ name: 'a', data: enc.encode('abc') }]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // the central directory points past the end
  const cut = bytes.slice();
  new DataView(cut.buffer).setUint32(cut.length - 6, 1 << 30, true);
  await assert.rejects(readZip(new Blob([cut])), { code: 'format' });
  // an encrypted entry or an unknown method gives no data
  const { entries } = await readZip(blob);
  assert.equal(await entryBlob(blob, { ...entries[0], flags: 1 }), null);
  assert.equal(await entryBlob(blob, { ...entries[0], method: 12 }), null);
});

test('a deflated entry that inflates past its size is refused without inflating it all', async () => {
  // 4 MiB of zeros deflate to a few KiB; the entry claims 1000 bytes
  const raw = new Uint8Array(4 * 1024 * 1024);
  const packed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const zip = new Blob([new Uint8Array(30), packed]);
  const entry = { name: 'x', method: 8, crc: 0, csize: packed.length, usize: 1000, offset: 0, flags: 0 };
  const head = new Uint8Array(30);
  new DataView(head.buffer).setUint32(0, 0x04034b50, true);
  assert.equal(await entryBlob(new Blob([head, packed]), entry), null);
  assert.ok(zip.size < 100000);
});
