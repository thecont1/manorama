"""Interactive C1 entry point. Run manually on the owner's Mac, never at startup."""
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys
from review import run, score, local


def choose(action):
    return Path(subprocess.check_output(["osascript","-e",
        "POSIX path of ("+action+")"],text=True).rstrip("\n"))


def main():
    base = Path.home()/"Library/Application Support/Manorama-Evidence"
    if sys.argv[1:] == ["score"]:
        sheet = choose('choose file with prompt "Choose the review.html you marked"')
        votes = choose('choose file with prompt "Choose the exported choices JSON"')
        if not sheet.parent.resolve().is_relative_to(base.resolve()):
            raise ValueError("Choose a guided review")
        score(sheet.parent, votes, set())
        return
    folder = choose('choose folder with prompt "Choose a fully local folder of photographs, not a cloud folder"')
    count = int(input("How many examples? Enter 1, 3 or 5 [1]: ") or "1")
    if count not in (1,3,5):
        raise ValueError("Expected 1, 3 or 5")
    seeds = []
    for i in range(count):
        p = choose(f'choose file with prompt "Choose example {i+1} from the selected folder"')
        if not p.is_relative_to(folder) or not local(p):
            raise ValueError("Choose a local photograph inside the selected folder")
        seeds.append(p.relative_to(folder).as_posix())
    out = base/datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    out.mkdir(parents=True,mode=0o700)
    spec = dict(seeds=seeds)
    (out/"examples.json").write_text(json.dumps(spec))
    run(folder,spec,out)
    print("Private evidence directory:",out)
    subprocess.run(["open",out/"review.html"],check=True)


if __name__=="__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        if error.cmd[0] != "osascript":
            raise
        sys.exit("File selection cancelled or unavailable.")
