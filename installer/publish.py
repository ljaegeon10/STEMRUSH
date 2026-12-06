"""Send the game's current code to every installed copy.

    python installer/publish.py

Makes dist/update/ (latest.txt and files/), signed with the update key. Upload everything in that
folder to the address in installer/update.json: files/ first, latest.txt last. Installed copies
look every 3 minutes, swap in only the files that changed, restart the game server only when
Python code changed (and only while no song is being made), and an open game page reloads itself
once it is back on the song list. Run it with the game's own Python (it needs pycryptodomex).
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import updates  # noqa: E402

OUT = updates.ROOT / "dist" / "update"


def main():
    url = json.loads((updates.INST / "update.json").read_text(encoding="utf-8")).get("url", "")
    key = updates.load_key(create=False)
    OUT.mkdir(parents=True, exist_ok=True)
    files = updates.app_files()
    seq, label, _ = updates.write_bundle(OUT, files, key)
    print(f"update {label} (seq {seq}): {len(files)} files -> {OUT}")
    if url:
        print(f"upload the folder's contents to {url}/  (files/ first, latest.txt last)")
    else:
        print("installer/update.json has no url yet: installed copies don't look for updates")


if __name__ == "__main__":
    main()
