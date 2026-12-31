# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["pillow==13.0.0"]
# ///
"""Offline W1 delivery audit. Produce provisional matches for an order check."""
import argparse
import collections
import io
import json
import os
import re
from pathlib import Path

from PIL import Image, ImageChops, ImageOps, ImageStat

from forwarding import HELPER, LIMIT, Rejected, native, require, sha


ROUTES = ("Standard", "HD", "Document", "Forwarded-Standard", "Forwarded-HD")


def inspect_jpeg(data):
    with Image.open(io.BytesIO(data)) as image:
        size = image.size
        require(image.format == "JPEG" and size[0] * size[1] <= 48_000_000, "unsupported")
        exif = image.getexif()
        details = {
            "width": size[0], "height": size[1], "exif": bool(exif),
            "gps_ifd": 34853 in exif, "icc": bool(image.info.get("icc_profile")),
            "segments": sorted({marker for marker, _ in image.applist}),
        }
        image.draft("RGB", (128, 128))
        # Only in-memory comparison descriptors, never exported images.
        pixels = ImageOps.exif_transpose(image).convert("RGB")
        return details, pixels.resize((32, 32), Image.Resampling.BOX)


def identify(data, references, by_digest):
    digest = sha(data)
    details, image = inspect_jpeg(data)
    details.update(sha256=digest, bytes=len(data))
    if digest in by_digest:
        return by_digest[digest], {**details, "match": "identical"}
    distances = []
    for order, reference in references.items():
        difference = ImageChops.difference(image, reference)
        distances.append((sum(ImageStat.Stat(difference).mean) / 3, order))
    distances.sort()
    best, order = distances[0]
    margin = distances[1][0] - best
    details.update(distance=round(best, 3), margin=round(margin, 3))
    # Avoid guessing between near-identical frames. Resolve these by send order.
    if best > 8 or margin < 2:
        return None, {**details, "match": "needs-review"}
    return order, {**details, "match": "visual"}


def recovery(bits, expected, codes):
    if bits is None:
        return "absent"
    require(isinstance(bits, str) and re.fullmatch("[01]{61}", bits), "decoder-response")
    if bits == expected:
        return "exact"
    return "wrong-record" if bits in codes else "unknown-code"


def score(rows, deliveries, decode, document=False):
    codes = {r["expected"] for r in rows if "expected" in r}
    results = []
    for row in rows:
        number = row["order"]
        item = {"order": number}
        results.append(item)
        matches = deliveries.get(number, [])
        if "failure" in row:
            item["result"] = "export-" + row["failure"]
        elif not matches:
            item["result"] = "missing"
        elif len(matches) > 1:
            item["result"] = "duplicate"
        else:
            path, info = matches[0]
            item.update(info)
            if info["match"] == "identical":
                # The frozen export already passed native watermark readback.
                item["result"] = "identical"
            else:
                data = path.read_bytes()
                require(sha(data) == info["sha256"], "delivery changed")
                try:
                    item["result"] = recovery(decode(data), row["expected"], codes)
                except Rejected as error:
                    item["result"] = "decoder-" + str(error)
    counts = collections.Counter(r["result"] for r in results)
    return {
        "denominator": len(rows), "counts": dict(counts),
        "successful": counts["identical"] + (0 if document else counts["exact"]),
        "items": results,
    }


def audit(root, fingerprint, models, device, route):
    raw = (root / "manifest.json").read_bytes()
    require(sha(raw) == fingerprint, "wrong manifest")
    manifest = json.loads(raw)
    require(not manifest["synthetic"] and manifest["helperSha256"] == sha(HELPER.read_bytes()),
            "not the pilot helper or batch")
    rows = manifest["items"]
    require([r["order"] for r in rows] == list(range(1, 201)), "order")
    require([(r["order"], r["failure"]) for r in rows if "failure" in r] == [(42, "readback")],
            "unexpected cohort")
    folder = root / "WhatsApp" / "Received" / device / route
    files = sorted(p for p in folder.iterdir() if p.name != ".DS_Store")
    require(files and all(p.is_file() and not p.is_symlink() for p in files),
            "expected delivered files in one nonempty folder")
    references, by_digest = {}, {}
    for row in rows:
        if "failure" in row:
            continue
        order = row["order"]
        data = (root / "review" / f"{order:03}.jpg").read_bytes()
        require(sha(data) == row["sha256"], "reference changed")
        references[order] = inspect_jpeg(data)[1]
        by_digest[row["sha256"]] = order

    # Finish every assignment before invoking the decoder. Never match by code.
    subset = rows if route in ("Standard", "HD") else rows[:20]
    wanted = {row["order"] for row in subset}
    deliveries = collections.defaultdict(list)
    unresolved = []
    for index, path in enumerate(files, 1):
        try:
            require(0 < path.stat().st_size <= LIMIT, "size")
            order, info = identify(path.read_bytes(), references, by_digest)
        except (OSError, ValueError, Image.DecompressionBombError):
            unresolved.append({"input": index, "match": "unreadable-or-unsupported"})
            continue
        info["input"] = index
        if order not in wanted:
            unresolved.append({**info, "out_of_set": order})
        else:
            deliveries[order].append((path, info))

    def decode(data):
        return native(models, "candidate", data)["bits"]

    report = score(subset, deliveries, decode, document=route == "Document")
    report.update(manifest=fingerprint, device=device, route=route, delivered=len(files),
                  unresolved=unresolved, duplicates={n: [info for _, info in items]
                  for n, items in deliveries.items() if len(items) > 1},
                  provisional=True)
    return report


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("fingerprint")
    parser.add_argument("models", type=Path)
    parser.add_argument("device", choices=("Phone", "Mac"))
    parser.add_argument("route", choices=ROUTES)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    result = audit(args.root, args.fingerprint, args.models, args.device, args.route)
    with args.report.open("x") as output:
        json.dump(result, output, indent=2)
    print("Provisional; check send order and delivery provenance before accepting.")
    print(result["counts"], "unresolved:", len(result["unresolved"]))
