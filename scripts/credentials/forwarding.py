# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["pillow==13.0.0"]
# ///
"""W1 offline export. Only the numbered JPEGs are candidates for owner review."""
import argparse
import base64
import hashlib
import io
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

from PIL import Image


HELPER = Path(__file__).resolve().parents[2] / "crates/durable/target/release/manorama-credentials"
LIMIT = 128 * 1024**2


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Rejected(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Rejected(reason)


def native(models, command, data):
    try:
        result = subprocess.run(
            [HELPER, command, models], input=data, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=180, check=True,
        )
    except subprocess.TimeoutExpired:
        raise Rejected("timeout") from None
    except subprocess.CalledProcessError:
        raise Rejected("helper stopped") from None
    reply = json.loads(result.stdout)
    if "error" in reply:
        reason = reply["error"]
        require(reason in {"readback", "ineligible", "large", "unreadable", "verification",
                           "profile", "encode", "mark", "dimensions"}, "helper")
        raise Rejected(reason)
    return reply


def trial(models, data):
    before = native(models, "check", data)
    require(before["eligible"] is True, "ineligible")
    result = native(models, "trial", data)
    jpeg = base64.b64decode(result["jpeg"], validate=True)
    digest = sha(jpeg)
    require(digest == result["digest"], "digest")
    require(re.fullmatch("[01]{61}", result["bits"]), "code")
    after = native(models, "check", jpeg)
    require(after["status"] in ("trusted", "unlisted") and after["complete"] is True
            and after["location"] is False, "verification")
    size = before["width"], before["height"]
    with Image.open(io.BytesIO(jpeg)) as image:
        require(image.size == size and image.format == "JPEG", "dimensions")
        # Reject unexpected metadata carriers, including EXIF, XMP, IPTC and comments.
        for marker, payload in image.applist:
            require((marker == "APP0" and payload.startswith(b"JFIF\0"))
                    or (marker == "APP2" and payload.startswith(b"ICC_PROFILE\0"))
                    or (marker == "APP11" and payload.startswith(b"JP")), "metadata")
    return jpeg, {"sha256": digest, "width": size[0], "height": size[1],
                  "bytes": len(jpeg), "expected": result["bits"]}


def inputs(path):
    rows = json.loads(path.read_bytes())
    require(isinstance(rows, list) and len(rows) == 200, "cohort size")
    seen = set()
    for row in rows:
        source = Path(row["path"])
        digest = row["sha256"]
        require(source.is_absolute() and not source.is_symlink() and source.is_file()
                and source.stat().st_size <= LIMIT, "source")
        require(re.fullmatch("[0-9a-f]{64}", digest) and digest not in seen, "cohort digest")
        seen.add(digest)
        require(sha(source.read_bytes()) == digest, "source changed")
    return rows


def export(models, rows, output, synthetic=False):
    output.mkdir(mode=0o700)
    copies = output / "review"
    copies.mkdir(mode=0o700)
    return finish_batch(models, rows, output, [], synthetic)


def finish_batch(models, rows, output, results, synthetic=False):
    copies = output / "review"
    codes = {item["expected"] for item in results if "expected" in item}
    start = len(results)
    for index, row in enumerate(rows[start:], start + 1):
        data = Path(row["path"]).read_bytes()
        require(sha(data) == row["sha256"], "source changed")
        entry = {"order": index, "sourceSha256": row["sha256"]}
        results.append(entry)
        try:
            jpeg, fields = trial(models, data)
        except Rejected as error:
            # Only controlled error labels enter the manifest, never raw helper output.
            entry["failure"] = str(error)
            continue
        require(fields["expected"] not in codes, "duplicate code")
        codes.add(fields["expected"])
        name = f"{index:03}.jpg"
        with (copies / name).open("xb") as file:
            file.write(jpeg)
        require(sha((copies / name).read_bytes()) == fields["sha256"], "write")
        entry.update(fields, file=name)

    manifest = {"version": 1, "synthetic": synthetic, "helperSha256": sha(HELPER.read_bytes()),
                "quality": 98, "items": results}
    frozen = (json.dumps(manifest, indent=2) + "\n").encode()
    with (output / "manifest.json").open("xb") as file:
        file.write(frozen)
        file.flush()
        os.fsync(file.fileno())
    (output / "manifest.json").chmod(0o400)
    if not synthetic:
        print(f"{len(codes)}/{len(rows)} exported; manifest SHA-256: {sha(frozen)}")
    return manifest


def self_test(models):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        exif = Image.Exif()
        exif[0x8769] = {0xA001: 1}
        exif[0x010F] = "synthetic-camera"
        source = root / "private-name.jpg"
        image = Image.effect_mandelbrot((1024, 768), (-2, -1.2, 1, 1.2), 32).convert("RGB")
        image.save(source, quality=98, exif=exif)
        other = root / "unsigned.jpg"
        image.save(other)
        rows = [{"path": str(p), "sha256": sha(p.read_bytes())} for p in (source, other)]
        stopped = subprocess.CompletedProcess([], 0, stdout=b'{"error":"readback"}')
        with patch.object(subprocess, "run", return_value=stopped):
            rejected = export(models, rows, root / "readback", synthetic=True)
        require([r.get("failure") for r in rejected["items"]] == ["readback", "readback"],
                "native rejection stopped batch")
        output = root / "test"
        report = export(models, rows, output, synthetic=True)
        first, second = report["items"]
        require("file" in first and second.get("failure") == "ineligible", "synthetic outcome")
        require("private-name" not in json.dumps(report) and "secret" not in json.dumps(report),
                "private fields")
        jpeg = (output / "review" / first["file"]).read_bytes()
        require(b"synthetic-camera" not in jpeg and b"private-name" not in jpeg, "metadata")
        require(sha(source.read_bytes()) == rows[0]["sha256"], "original changed")
        try:
            export(models, rows, output, synthetic=True)
        except FileExistsError:
            print("PASS: signed synthetic export, metadata, exclusion, source integrity, no overwrite")
            return
        raise RuntimeError("existing batch reused")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("models", type=Path)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--cohort", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.self_test and not (args.cohort or args.output):
        self_test(args.models)
    elif not args.self_test and args.cohort and args.output:
        export(args.models, inputs(args.cohort), args.output)
    else:
        parser.error("choose --self-test or both --cohort and --output")
