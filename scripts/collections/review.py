"""Offline, pooled blind review. Run only against a deliberately chosen local folder."""
import hashlib
import html
import io
import json
import os
from pathlib import Path
import random
import resource
import sqlite3
import subprocess
import sys
import time
from PIL import Image, ImageOps, ImageCms
import pillow_heif
from encoder import ROOT, SHA, tensor

pillow_heif.register_heif_opener()
os.umask(0o077)
VERSION = SHA + ":vision2-fit512:rgb-fit224:1"


def local(path):
    st = path.lstat()
    return not path.is_symlink() and st.st_blocks > 0 and not (getattr(st, "st_flags", 0) & 0x40000000)


def files(folder):
    for base, dirs, names in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and
                         not (Path(base)/d).is_symlink() and
                         not (getattr((Path(base)/d).stat(), "st_flags", 0) & 0x40000000))
        for name in sorted(names):
            p = Path(base)/name
            if not name.startswith(".") and p.suffix.lower() in {".jpg",".jpeg",".png",".heic",".heif",".webp"}:
                yield p


def pixels(path, box):
    with Image.open(path) as original:
        im = ImageOps.exif_transpose(original)
        if box is not None:
            l, t, r, b = box
            if not 0 <= l < r <= 1 or not 0 <= t < b <= 1:
                raise ValueError("Region must be left,top,right,bottom in 0..1")
            im = im.crop((l*im.width, t*im.height, r*im.width, b*im.height))
        if im.mode == "P":
            # The profile describes the palette's colours; ImageCms cannot read indices.
            im = im.convert("RGB")
        if im.info.get("icc_profile"):
            im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(im.info["icc_profile"])),
                                          ImageCms.createProfile("sRGB"), outputMode="RGB")
        return im.convert("RGB")


def fitted(im, side):
    out = Image.new("RGB", (side, side), (127,127,127))
    reduced = ImageOps.contain(im, (side, side), Image.Resampling.LANCZOS) if max(im.size)>side else im
    out.paste(reduced, ((side-reduced.width)//2, (side-reduced.height)//2))
    return out


def index(folder, paths, db, box):
    import onnxruntime as ort
    model = ort.InferenceSession(str(ROOT/"encoder.onnx"), providers=["CPUExecutionProvider"])
    db.execute("CREATE TABLE IF NOT EXISTS prints (key TEXT PRIMARY KEY, a BLOB, b BLOB)")
    proc = subprocess.Popen([ROOT/"vision"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    rows, skipped = [], 0
    try:
        for i, path in enumerate(paths):
            region = box if box and i == len(paths)-1 else None
            if not local(path):
                skipped += 1
                continue
            st = path.stat()
            key = hashlib.sha256(str((VERSION, path, st.st_size, st.st_mtime_ns, region)).encode()).hexdigest()
            pair = db.execute("SELECT a,b FROM prints WHERE key=?", (key,)).fetchone()
            if not pair or list(map(len, pair)) != [3072, 1536]:
                try:
                    im = pixels(path, region)
                except (OSError, ImageCms.PyCMSError):
                    skipped += 1
                    continue
                proc.stdin.write(fitted(im,512).tobytes())
                proc.stdin.flush()
                a = proc.stdout.read(3072)
                b = model.run(None, {"pixels": tensor(fitted(im,224))})[0].tobytes()
                if len(a)!=3072 or len(b)!=1536:
                    raise RuntimeError("Extractor unavailable")
                pair = a,b
                db.execute("INSERT OR REPLACE INTO prints VALUES(?,?,?)", (key,a,b))
            rows.append((path.relative_to(folder).as_posix(), key, *pair))
            if i % 32 == 0:
                db.commit()
                print("Checked", i+1, "of", len(paths), flush=True)
        db.commit()
    finally:
        proc.stdin.close()
        proc.stdout.close()
        proc.wait()
    print("Skipped", skipped)
    return rows


def sheet(out, folder, rows, arms, seeds):
    pool = sorted({i for order in arms.values() for i in order[:20]})
    random.SystemRandom().shuffle(pool)
    def photo(i):
        uri = html.escape((folder/rows[i][0]).as_uri(), quote=True)
        return f'<img loading="lazy" src="{uri}" alt="Photograph {i}">'
    cards = []
    for i in pool:
        choices = "".join(f'<label><input required type="radio" name="{i}" value="{v}">{v}</label>'
                          for v in ["Keep", "Related", "No", "Unavailable"])
        cards.append(f'<fieldset>{photo(i)}<div>{choices}</div></fieldset>')
    token = hashlib.sha256(json.dumps([arms,[r[1] for r in rows]],sort_keys=True).encode()).hexdigest()
    (out/"orders.json").write_text(json.dumps(dict(token=token,arms=arms,items=[r[0] for r in rows])))
    page = """<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'">
    <title>Journal selection</title><style>
    body{background:#151515;color:#eee;font:16px system-ui;margin:3vw}
    main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,390px),1fr));gap:24px}
    img{max-width:100%;max-height:55vh}header img{max-height:110px;margin-right:8px}
    fieldset{border:none;margin:0;padding:0;min-width:0}label,button{display:inline-block;padding:12px 6px}
    button{font:inherit;margin:15px 0}</style><h1>Which would you keep?</h1>
    <p>Keep the photographs you would revisit. Choose Related for the right subject but not your choice.
    Choose Unavailable if an image fails to open.</p><header>""" + "".join(map(photo,seeds)) + """
    </header><form><main>""" + "".join(cards) + """</main><button>Export choices</button></form>
    <script>document.querySelector('form').onsubmit=e=>{e.preventDefault();
    let a=document.createElement('a');a.download='choices.json';
    a.href=URL.createObjectURL(new Blob([JSON.stringify({token:'""" + token + """',
    votes:Object.fromEntries(new FormData(e.target))})],{type:'application/json'}));a.click()}</script>"""
    (out/"review.html").write_text(page)
    print("Blind candidates:",len(pool))


def score(out, choices, known):
    report=json.loads((out/"orders.json").read_text())
    votes=json.loads(choices.read_text())
    if votes["token"] != report["token"]:
        raise ValueError("Choices belong to a different review")
    for name, order in sorted(report["arms"].items()):
        marks=[votes["votes"][str(i)] for i in order[:20]]
        k=sum(report["items"][i] in known for i in order)
        print(name, "keep", marks.count("Keep"), "/",len(marks), "related only",marks.count("Related"),
              "unavailable",marks.count("Unavailable"), "known@100", f"{k}/{len(known)}" if known else "n/a")


def run(folder, spec, out):
    if folder.is_symlink() or not folder.is_dir() or getattr(folder.stat(),"st_flags",0)&0x40000000:
        raise ValueError("Choose a materialised local directory")
    folder=folder.resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    if out.is_symlink() or out.stat().st_mode & 0o077 or out.resolve().is_relative_to(folder):
        raise ValueError("Use a private output directory outside the photographs")
    start=time.monotonic()
    paths=list(files(folder))
    seeds=spec["seeds"]
    if not 1<=len(seeds)<=5 or len(set(seeds))!=len(seeds):
        raise ValueError("Choose one to five distinct examples")
    box=spec.get("region")
    if box:
        if folder/seeds[0] not in paths:
            raise ValueError("Unknown seed")
        paths.append(folder/seeds[0])
    cache=out/"prints.sqlite"
    db=sqlite3.connect(cache)
    try:
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise sqlite3.DatabaseError("Invalid cache")
    except sqlite3.DatabaseError:
        db.close()
        cache.rename(out/f"unreadable-{time.time_ns()}.sqlite")
        db=sqlite3.connect(cache)
    rows=index(folder, paths, db, box)
    if box and (not rows or rows[-1][0]!=seeds[0] or len({r[1] for r in rows if r[0]==seeds[0]})!=2):
        raise ValueError("Region unavailable")
    db.execute("CREATE TEMP TABLE live (key TEXT PRIMARY KEY)")
    db.executemany("INSERT INTO live VALUES(?)", [(r[1],) for r in rows])
    db.execute("DELETE FROM prints WHERE key NOT IN (SELECT key FROM live)")
    db.commit()
    db.close()
    names=[r[0] for r in rows]
    groups=list(range(len(rows)))
    for burst in spec.get("bursts",[]):
        # Overlapping lists describe one burst; relabel everything they reach.
        touched={groups[names.index(member)] for member in burst}
        groups=[names.index(burst[0]) if g in touched else g for g in groups]
    q=dict(seeds=list(map(names.index,seeds)),reject=list(map(names.index,spec.get("reject",[]))),
           groups=groups,region=len(rows)-1 if box else None)
    if set(q["seeds"]) & set(q["reject"]):
        raise ValueError("An example cannot be rejected")
    print("Index seconds",round(time.monotonic()-start,3),"bytes",(out/"prints.sqlite").stat().st_size)
    arms={}
    for idx, engine, width in [(2,"Vision",768),(3,"DINO",384)]:
        query=out/"query.json"
        query.write_text(json.dumps(dict(q,width=width)))
        start=time.monotonic()
        orders=json.loads(subprocess.check_output([ROOT/"rank",query],input=b"".join(r[idx] for r in rows)))
        print(engine,"all rankings seconds",round(time.monotonic()-start,3),
              "identical top100",all(v==orders[k.replace("float/","int8/")] for k,v in orders.items() if k.startswith("float/")))
        arms.update({engine+"/"+k:v for k,v in orders.items()})
    sheet(out,folder,rows,arms,q["seeds"])
    print("Peak process RSS bytes",resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)


if __name__=="__main__":
    mode, folder, config, out = sys.argv[1:]
    spec=json.loads(Path(config).read_text())
    if mode=="review":
        run(Path(folder),spec,Path(out))
    elif mode=="score":
        score(Path(out),Path(folder),set(spec.get("known",[]))-set(spec["seeds"])-set(spec.get("reject",[])))
    else:
        raise ValueError("Expected review or score")
