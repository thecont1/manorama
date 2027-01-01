"""Read the benchmark's JSON lines, never the photographs."""
from collections import Counter
import json
from pathlib import Path
from statistics import median
import sys


def read(path, count):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if [r["i"] for r in rows] != list(range(count)):
        raise ValueError(f"missing, repeated or unordered rows: {path}")
    return rows


def metric(row, key, index):
    value = row[key][index]
    # PSNR is infinite for an exact comparison and serialised as null;
    # the row still belongs in the statistics, at infinite quality.
    if index == 0 and value is None:
        return float("inf")
    return value


def summarize(rows):
    routes = {}
    for key in sorted({key for row in rows for key in row["routes"]}):
        scores = Counter(row["routes"][key] for row in rows if key in row["routes"])
        routes[key] = f"{scores['exact']}/{sum(scores.values())}"
        if scores["wrong_record"]:
            raise ValueError(f"wrong local record on {key}")
    stats = {k: [round(median(metric(row, k, j) for row in rows), 6) for j in (0, 1)]
             for k in ("total", "incremental", "codec", "lossless")}
    stats.update({k+"_bytes": median(row[k] for row in rows) for k in ("jpeg", "baseline", "png")})
    stats["ms"] = median(row["ms"] for row in rows)
    return dict(n=len(rows), **routes, **stats)


def main(folder):
    for phase in ("positive", "holdout"):
        rows = read(folder / (phase + ".jsonl"), 200)
        print(phase, summarize(rows))
        for label, group in [
            ("passed export", [r for r in rows if r["routes"]["jpeg95"] == "exact"]),
            ("<512", [r for r in rows if max(r["size"]) < 512]),
            ("512+", [r for r in rows if max(r["size"]) >= 512]),
            ("1080+", [r for r in rows if max(r["size"]) >= 1080]),
            *((g, [r for r in rows if r["group"] == g]) for g in sorted({r["group"] for r in rows}))
        ]:
            if group:
                print(label, summarize(group))
        print("ranges", min(max(r["size"]) for r in rows), max(max(r["size"]) for r in rows),
              "p95 ms", sorted(r["ms"] for r in rows)[189],
              "lowest total PSNR", min(metric(r, "total", 0) for r in rows),
              "lowest total SSIM", min(r["total"][1] for r in rows))
    controls = Counter(row["result"] for row in read(folder / "controls.jsonl", 10000))
    print("controls", controls)
    if controls["wrong_record"] or controls["exact"]:
        raise ValueError("incorrect match")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
