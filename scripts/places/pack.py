"""Offline GeoNames snapshot compiler. No photo input or runtime network access."""
import gzip
import hashlib
from pathlib import Path
import struct
import sys
import zipfile
import subprocess

HASHES = {
    "cities1000":"d8b7b14a76152168ab356fbdc50b6a75df51deada67bb9093dfb1c4e4287f612",
    "allCountries":"179d6cc1d6a19b97e9a7940c5d30d11c5598689bfe7234a6c55b382b2b0716a1",
}
BASE = "https://download.geonames.org/export/dump/"
directory = Path(sys.argv[1])
directory.mkdir(exist_ok=True, parents=True)
destinations = set(b"PRK PRKN RESN RESW ISL BCH LK PK HSTS GDN".split())
layers = [{}, {}, {}]

for source, digest in HASHES.items():
    path = directory / (source+".zip")
    if not path.exists():
        subprocess.run(["curl","-fsSL",BASE+path.name,"-o",path],check=True)
    with path.open("rb") as f:
        if hashlib.file_digest(f,"sha256").hexdigest() != digest:
            raise ValueError("GeoNames release changed; review before refreshing pins")
    with zipfile.ZipFile(path) as archive, archive.open(source+".txt") as f:
        for line in f:
            fields = line.rstrip(b"\n").split(b"\t")
            code = fields[7]
            if code == b"PPLX":
                layer = 1
            elif source == "cities1000":
                layer = 0
            elif code in destinations:
                layer = 2
            else:
                continue
            ident = int(fields[0])
            lat, lon = (round(float(x)*100000) for x in fields[4:6])
            name, cc, zone = fields[1], fields[8], fields[17]
            if len(cc)!=2 or not name or len(name)>255 or len(zone)>255:
                continue
            layers[layer][ident] = (lat,lon,cc,name,zone,code)


def pack(selected):
    zones = sorted({row[4] for layer in selected for row in layer.values()})
    indices = {z:i for i,z in enumerate(zones)}
    data = bytearray(b"MP01"+bytes.fromhex("".join(HASHES.values())))
    data.extend(struct.pack("<H",len(zones)))
    for z in zones:
        data.extend(bytes([len(z)])+z)
    rows = sorted((row[0],row[1],ident,k,row) for k,layer in enumerate(selected)
                  for ident,row in layer.items())
    data.extend(struct.pack("<I",len(rows)))
    for lat,lon,ident,k,(_,_,cc,name,zone,_) in rows:
        data.extend(struct.pack("<iiIB2sHB",lat,lon,ident,k,cc,indices[zone],len(name)))
        data.extend(name)
    return gzip.compress(data,compresslevel=6,mtime=0)


for layer in layers:
    print("Layer",len(layer),len(pack([layer])),flush=True)
for codes in [destinations, destinations - {b"LK", b"ISL"}, set(b"PRK PRKN RESN RESW BCH HSTS GDN".split()),
              set(b"PRKN RESN RESW HSTS".split()), set()]:
    chosen = {k:v for k,v in layers[2].items() if v[-1] in codes}
    data = pack([layers[0],layers[1],chosen])
    print("Combined", sorted(codes), len(chosen),len(data),flush=True)
    if len(data)<=10000000:
        Path(__file__).with_name("places.bin").write_bytes(data)
        break
else:
    raise ValueError("Revisit slice; no pack fits")
