# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["pillow==13.0.0", "numpy==1.26.4"]
# ///
"""Offline screening only. Never write image data, paths or codes to results."""
import hashlib
import io
import json
import resource
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image


def payload(i):
    # Repeatable test vectors, never production identifiers.
    digest = hashlib.sha256(f"pilot-001:{i}".encode()).digest()
    return f"{int.from_bytes(digest[:8], 'big'):064b}"[:61].encode()


codes = {payload(i) for i in range(200)}
assert len(codes) == 200


def classify(bits, expected=None):
    if not bits:
        return "absent"
    if bits == expected:
        return "exact"
    if bits in codes:
        return "wrong_record"
    return "unknown61" if len(bits) == 61 else "other_schema"


def request(worker, data, bits=b""):
    worker.stdin.write((b"E" if bits else b"D") + len(data).to_bytes(4, "big") + data + bits)
    worker.stdin.flush()
    size = worker.stdout.read(4)
    if len(size) != 4:
        raise RuntimeError("worker stopped")
    n = int.from_bytes(size, "big")
    result = worker.stdout.read(n)
    if len(result) != n:
        raise RuntimeError("truncated response")
    return result


def export(im, quality=None):
    buf = io.BytesIO()
    if quality is None:
        im.save(buf, "PNG")
    else:
        im.save(buf, "JPEG", quality=quality, subsampling=0 if quality == 95 else 2)
    return buf.getvalue()


def metrics(a, b):
    # RGB PSNR and mean nonoverlapping 8x8 luma SSIM, population moments.
    assert a.size == b.size
    delta = np.asarray(a, dtype=np.float32) - np.asarray(b, dtype=np.float32)
    mse = np.mean(delta * delta, dtype=np.float64)
    def blocks(im):
        x = np.asarray(im.convert("L"), dtype=np.float64)
        h, w = (s // 8 for s in x.shape)
        return x[:8*h, :8*w].reshape(h, 8, w, 8).transpose(0, 2, 1, 3).reshape(-1, 64)
    x, y = blocks(a), blocks(b)
    u, v = x.mean(1), y.mean(1)
    x -= u[:, None]
    y -= v[:, None]
    c1, c2 = 2.55**2, 7.65**2
    ssim = ((2*u*v+c1)/(u*u+v*v+c1) *
            (2*(x*y).mean(1)+c2)/((x*x).mean(1)+(y*y).mean(1)+c2))
    return [round(10*np.log10(255**2/mse), 4) if mse else None, round(ssim.mean(), 7)]


def positive(worker, data, i):
    im = Image.open(io.BytesIO(data)).convert("RGB")
    im.info.clear()
    bits = payload(i)
    baseline = export(im, 95)
    start = time.monotonic()
    png = request(worker, export(im), bits)
    marked = Image.open(io.BytesIO(png)).convert("RGB")
    assert marked.size == im.size
    output = export(marked, 95)
    def check(blob):
        return classify(request(worker, blob), bits)
    routes = {"jpeg95": check(output)}
    elapsed = round(1000*(time.monotonic()-start), 2)
    copy = Image.open(io.BytesIO(output)).convert("RGB")
    routes["png"] = check(png)
    routes["jpeg85"] = check(export(copy, 85))
    routes["jpeg70"] = check(export(copy, 70))
    for edge in (2048, 1080):
        if max(copy.size) > edge:
            small = copy.copy()
            small.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            routes[f"edge{edge}q85"] = check(export(small, 85))
    for pct in (90, 75):
        x, y = (s*(100-pct)//200 for s in copy.size)
        routes[f"crop{pct}q85"] = check(export(copy.crop((x, y, copy.width-x, copy.height-y)), 85))
    codec = Image.open(io.BytesIO(baseline)).convert("RGB")
    return dict(size=im.size, ms=elapsed, jpeg=len(output), png=len(png),
                baseline=len(baseline), total=metrics(im, copy), codec=metrics(im, codec),
                incremental=metrics(codec, copy), lossless=metrics(im, marked), routes=routes)


def candidates(folder, seen, controls=False):
    for path in sorted(folder.rglob("*.JPEG")):
        data = path.read_bytes()
        digest = hashlib.sha256(data).digest()
        if digest in seen or b"c2pa" in data.lower():
            continue
        with Image.open(io.BytesIO(data)) as im:
            if (im.format != "JPEG" or im.mode != "RGB"
                    or min(im.size) < 128 or im.width*im.height > 6_000_000):
                continue
            if not controls and (im.getexif().get(274, 1) != 1 or im.info.get("icc_profile")
                                 or im.getexif().get_ifd(34665).get(40961, 1) != 1):
                continue
            seen.add(digest)
            yield digest, max(im.size), path


def sample(root):
    chosen = []
    seen = set()
    for folder in sorted((root/"val").glob("n*")):
        items = sorted(candidates(folder, seen))
        # Deliberately include larger images without upscaling small files.
        chosen.extend(items[:10] + sorted(items[10:], key=lambda it: -it[1])[:10])
    assert len(chosen) == 200
    return chosen


def main(root, binary, models, mode):
    chosen = sample(root)
    if mode in ("controls", "holdout"):
        seen = {d for d, _, _ in chosen}
        chosen = sorted(candidates(root, seen.copy(), controls=True))[:10000]
        assert len(chosen) == 10000
        if mode == "holdout":
            seen.update(d for d, _, _ in chosen)
            chosen = sorted(item for item in candidates(root, seen) if item[1] >= 512)[:200]
            assert len(chosen) == 200
    elif mode != "positive":
        raise ValueError(mode)
    with subprocess.Popen([binary, models], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
        for i, (_, _, path) in enumerate(chosen):
            data = path.read_bytes()
            row = (positive(worker, data, i) if mode != "controls"
                   else dict(result=classify(request(worker, data))))
            print(json.dumps(dict(i=i, group=path.parent.name, **row)), flush=True)
        worker.stdin.close()
        if worker.wait():
            raise RuntimeError("worker failed")
    print("macOS peak RSS bytes (driver, child)", *[resource.getrusage(w).ru_maxrss
          for w in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN)], file=sys.stderr)


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
