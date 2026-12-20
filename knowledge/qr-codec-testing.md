# Checking the PWA's own QR encoder and decoder

## Situation

Changing `clients/freesia-pwa/js/qr/encode.js` or `decode.js` (our own QR code, no library, plan 5.1), or a scan fails in the field.

## Essence

The repository tests (`node --test clients/freesia-pwa/test/qr.test.js`) check the standard's constants (format code M/0 = `101010000010010`, version 7 code `000111110010010100`, capacities, alignment positions), round trips through module grids at every level, error correction with 25 flipped modules, and decoding of rendered images with rotation, a true projective tilt (`v / (1 - p·v/n)`), noise, uneven light and mirroring. A round trip only proves that the encoder and decoder agree with each other; an independent decoder proves the encoder follows the standard.

## Solution

Cross-check the encoder with jsQR in a scratch directory (not in the repository):

```sh
mkdir qrcheck && cd qrcheck && npm init -y && npm install jsqr@1.4.0
```

then render `encodeQR(bytes, level)` at 4 px per module with a 4-module quiet zone into RGBA and call `jsQR(pixels, w, h)`; compare `binaryData` with the input for lengths 1…2000 and levels L, M, Q, H. On 2026-12-11 all 48 cases decoded.

Cross-check the encoder with the browser's `BarcodeDetector` (plan 8, "QR codes"): it needs a browser, so it is a manual check, not a repository test. Start the `freesia-pwa` preview (`.claude/launch.json`, `python3 -m http.server 8090` in `clients/freesia-pwa`), open `http://localhost:8090/` in the built-in browser pane and run in the page:

```js
const { encodeQR } = await import('/js/qr/encode.js?' + Date.now());
const det = new BarcodeDetector({ formats: ['qr_code'] });
const out = [];
for (const level of ['L', 'M', 'Q', 'H']) for (const n of [1, 20, 100, 160, 300, 600, 1000]) {
  const text = Array.from({ length: n }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_{}":,'[(i * 37 + n) % 70]).join('');
  const qr = encodeQR(new TextEncoder().encode(text), level);
  const px = 4, q = 4, w = (qr.size + 2 * q) * px, c = new OffscreenCanvas(w, w), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, w); g.fillStyle = '#000';
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) g.fillRect((x + q) * px, (y + q) * px, px, px);
  const f = await det.detect(await createImageBitmap(c));
  out.push([level, n, qr.version, f.length === 1 && f[0].rawValue === text]);
}
out.filter((r) => !r[3])  // [] when every code was read
```

On 2026-12-14 all 28 codes (versions 1 to 36) were read. `qr.modules` is `[y][x]` of booleans. Only the page's own origin is needed; nothing is downloaded.

Decoder measurements (Node 24, Apple silicon): a version 10 code in a 640×480 frame decodes in about 5 ms; a frame of pure noise takes about 95 ms, so the scanner samples a frame every 150 ms and scales frames to at most 800 px.

## Pitfalls

- A "perspective" made by scaling coordinates by a factor linear in v is not projective: lines bend, and a correct decoder fails on it. Use a true projective map in tests.
- Under strong perspective the bottom-right corner is far from the parallelogram guess (35 px, about 9 modules, for tilt 0.25 on version 9). The decoder searches corner candidates over ±0.2·dimension modules in half-module steps, scores each by the fixed patterns (alignment pattern, far halves of the timing patterns, separators), and decodes the best few; small codes try more candidates since they have fewer fixed modules.
- Version 23 at tilt 0.25 still fails; keys are version 10 or less, and pasting the key as text always remains.

## Source

PWA implementation, 2026-12-11; the `BarcodeDetector` check, plan 8 follow-up, 2026-12-14.
