"""Run with the same Pillow and NumPy versions as measure.py."""
from io import BytesIO
import tempfile
from pathlib import Path

from PIL import Image, JpegImagePlugin
from measure import classify, export, metrics, payload, candidates
from report import read


assert classify(b"") == "absent"
assert classify(payload(0), payload(0)) == "exact"
assert classify(payload(1), payload(0)) == "wrong_record"
assert classify(payload(1)) == "wrong_record"
assert classify(b"1"*61) == "unknown61"
assert classify(b"1"*40) == "other_schema"
im = Image.new("RGB", (177, 129), (120, 60, 8))
assert metrics(im, im) == [None, 1]
assert metrics(im, Image.new("RGB", im.size, (121, 61, 9)))[0] == 48.1308
for q, sampling in [(95, 0), (85, 2), (70, 2)]:
    decoded = Image.open(BytesIO(export(im, q)))
    assert decoded.size == im.size and JpegImagePlugin.get_sampling(decoded) == sampling
assert Image.open(BytesIO(export(im))).tobytes() == im.tobytes()
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    for name in ("a", "b"):
        im.save(folder / (name + ".JPEG"))
    im.save(folder / "negative.JPEG", "PNG")
    im.save(folder / "profile.JPEG", icc_profile=b"unknown")
    im.save(folder / "signed.JPEG", comment=b"c2pa")
    exif = Image.Exif()
    exif[274] = 6
    im.save(folder / "rotated.JPEG", exif=exif)
    seen = set()
    assert len(list(candidates(folder, seen))) == 1
    assert len(list(candidates(folder, seen, controls=True))) == 2
    rows = folder / "rows"
    rows.write_text('{"i":0}\n')
    try:
        read(rows, 2)
    except ValueError:
        pass
    else:
        raise AssertionError("incomplete run accepted")
print("benchmark checks passed")
