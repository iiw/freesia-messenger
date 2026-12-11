# A logo with a painted "transparent" checkerboard

| File | Purpose |
|---|---|
| [cut.py](cut.py) | Cuts the picture out of the painted checkerboard and saves an RGBA PNG cropped to the content |

## Situation

An image supplied as a logo (often AI-generated) looks transparent: a grey and white checkerboard surrounds it. `file` shows a JPEG, or `sips -g hasAlpha` prints `no`. The checkerboard is part of the pixels. In a README it shows as a grey grid, and it can take half the area.

## Essence

The `freesia_logo.jpg` of 2026-12-11 was 2048×2048. Its checkerboard was neutral grey (r = g = b), at most 240 bright: 240/204 outside the "glass" plate and about 180–224 inside it. The flowers were cream or green, so they had colour (max − min ≥ 8) or were brighter than 246.

## Solution

1. Mark pixels that are neutral and no brighter than 246 as candidate background.
2. Group them into 4-connected regions. A large region (over about N²/2000 pixels) is background.
3. A small region is background only if it holds both checker shades (brightness std > 5). Flat white highlights on petals have std below 2 and stay.
4. Erode the mask by 1 px and blur it by 0.8 px. Crop to the content with a small margin.
5. Remove leftovers such as the plate's rim by hand. For Freesia, rows 762 and below were cleared and the stems faded over 22 rows. Then scale for the README: 512 px high, shown at `width="220"`.

```
python3 cut.py freesia_logo.jpg cut.png 1024 524
```

## How to verify

Composite the PNG on white, on `#0d1117` (GitHub dark) and on magenta. Magenta shows leftover grey checker cells. Zoom 2× into the gaps between stems.

## Pitfalls

- Lowering the region threshold alone (to 30) removed the checker leftovers but also punched a hole in a petal highlight. That is why step 3 checks for both shades.
- The edges keep a faint light rim, which is visible on dark backgrounds. A source with real transparency (PNG or SVG) avoids this.
- The Browser pane opens local HTML as a static snapshot. It does not load images from other folders, and screenshots of it are refused. Embed images as `data:` URIs.

## Source

Adding the logo to the README, 2026-12-11. The result is `docs/images/freesia-logo.png`.
