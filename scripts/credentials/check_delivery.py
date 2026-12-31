# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["pillow==13.0.0"]
# ///
"""Synthetic delivery checks. No WhatsApp, registry or user photos."""
import io
import sys
import tempfile
from pathlib import Path

from PIL import Image

from delivery import identify, inspect_jpeg, recovery, score
from forwarding import native, sha, trial


def fixture():
    buffer = io.BytesIO()
    exif = Image.Exif()
    exif[0x8769] = {0xA001: 1}
    image = Image.effect_mandelbrot((1024, 768), (-2, -1.2, 1, 1.2), 32).convert("RGB")
    image.save(buffer, "JPEG", quality=98, exif=exif)
    return buffer.getvalue()


def check(models):
    signed, fields = trial(models, fixture())
    expected = fields["expected"]
    other = ("1" if expected[0] == "0" else "0") + expected[1:]
    encoded = io.BytesIO()
    with Image.open(io.BytesIO(signed)) as image:
        image.save(encoded, "JPEG", quality=85)
    forwarded = encoded.getvalue()
    descriptor = inspect_jpeg(signed)[1]
    references = {1: descriptor, 2: Image.new("RGB", (32, 32), "green")}
    original = {sha(signed): 1}
    order, info = identify(forwarded, references, original)
    assert order == 1 and info["match"] == "visual"
    assert identify(forwarded, {1: descriptor, 2: descriptor}, original)[0] is None
    assert identify(signed, references, original)[1]["match"] == "identical"
    rows = [{"order": i, "expected": other} for i in range(1, 201)]
    rows[0]["expected"] = expected
    rows[41] = {"order": 42, "failure": "readback"}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "renamed.jpg"
        path.write_bytes(forwarded)
        entries = {order: [(path, info)]}
        # A real decode may fail on a synthetic pattern. Classification must still agree.
        bits = native(models, "candidate", forwarded)["bits"]
        report = score(rows, entries, lambda _: bits)
        assert report["denominator"] == 200 and report["counts"]["missing"] == 198
        assert report["counts"]["export-readback"] == 1
        assert report["successful"] == int(bits == expected)
        assert score(rows, entries, lambda _: other)["counts"]["wrong-record"] == 1
        assert score(rows, entries, lambda _: expected, document=True)["successful"] == 0
        assert score(rows, {1: entries[1] * 2}, lambda _: expected)["counts"]["duplicate"] == 1
        assert score(rows, entries, lambda _: None)["counts"]["absent"] == 1
        assert recovery("0" * 61, "1" * 61, {"1" * 61}) == "unknown-code"
        print("PASS: visual match, ambiguity, wrong record, document, duplicates, missing, denominator")
        print("Synthetic JPEG 85 readback:", report["items"][0]["result"])


if __name__ == "__main__":
    check(Path(sys.argv[1]))
