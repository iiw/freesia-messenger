# Cut the bouquet out of a JPEG whose "transparency" is a painted grey checkerboard.
import sys
from collections import deque
from PIL import Image, ImageFilter
import numpy as np
# Usage: python3 cut.py <src.jpg> <out.png> <work size, e.g. 1024> <min background region, e.g. 524>
src, out, N = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert("RGB").resize((N, N), Image.LANCZOS)
a = np.asarray(im).astype(int)
mx, mn = a.max(2), a.min(2)
bglike = ((mx - mn) <= 7) & (mx <= 246)          # neutral grey, not brighter than the checker
H, W = bglike.shape
lab = np.zeros((H, W), np.int32); sizes = [0]
flat = bglike.ravel(); labf = lab.ravel()
for start in np.flatnonzero(flat):
    if labf[start]: continue
    k = len(sizes); labf[start] = k; q = deque([start]); n = 0
    while q:
        p = q.popleft(); n += 1; y, x = divmod(p, W)
        for qn in ((p - W) if y else -1, (p + W) if y < H - 1 else -1, (p - 1) if x else -1, (p + 1) if x < W - 1 else -1):
            if qn >= 0 and flat[qn] and not labf[qn]:
                labf[qn] = k; q.append(qn)
    sizes.append(n)
sizes = np.array(sizes)
# a small region counts as background only if it shows both checker shades
v = a.mean(2).ravel()
cnt = np.bincount(labf, minlength=len(sizes)).astype(float)
s1 = np.bincount(labf, weights=v, minlength=len(sizes)); s2 = np.bincount(labf, weights=v * v, minlength=len(sizes))
std = np.sqrt(np.maximum(s2 / np.maximum(cnt, 1) - (s1 / np.maximum(cnt, 1)) ** 2, 0))
big = big | ((sizes > 30) & (std > 5)); big[0] = False
bg = big[lab] & bglike
alpha = Image.fromarray(np.where(bg, 0, 255).astype(np.uint8))
alpha = alpha.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(0.8))
rgba = im.copy(); rgba.putalpha(alpha)
al = np.asarray(alpha); ys, xs = np.nonzero(al > 16)
pad = N // 40
box = (max(xs.min() - pad, 0), max(ys.min() - pad, 0), min(xs.max() + pad + 1, W), min(ys.max() + pad + 1, H))
rgba.crop(box).save(out, optimize=True)
print("box", box, "size", rgba.crop(box).size)
