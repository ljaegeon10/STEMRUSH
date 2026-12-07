"""One copy of each song's audio, however many libraries have the song.

A song folder either holds its audio (audio.flac) or points at another folder's with audio.ref: the
path to that file, relative to the folder (the data drive's letter may change). A song added to a
second account only gets the pointer. When the folder that holds the file is deleted while others
still point at it, the file moves to the shared store (<data>/audio) first; a stored file nobody
points at any more goes.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import uuid
from collections import defaultdict
from pathlib import Path

OWN, REF = "audio.flac", "audio.ref"


def audio_path(d: Path) -> Path:
    """the song's audio: its own file, or the one its pointer names"""
    own = d / OWN
    if own.exists():
        return own
    try:
        return (d / (d / REF).read_text(encoding="utf-8").strip()).resolve()
    except (OSError, ValueError):
        return own


def has_audio(d: Path) -> bool:
    return audio_path(d).exists()


def point(d: Path, target: Path):
    """d plays target's audio from now on"""
    (d / REF).write_text(os.path.relpath(target, d), encoding="utf-8")
    (d / OWN).unlink(missing_ok=True)
    for c in d.glob("audio.guest.*"):   # compressed copies for other computers: the target has its own
        c.unlink(missing_ok=True)


def _pointing_at(target: Path, dirs, but: Path | None = None) -> list[Path]:
    t = target.resolve()
    return [o for o in dirs if o != but and (o / REF).exists() and not (o / OWN).exists() and audio_path(o) == t]


def _drop(f: Path):
    f.unlink(missing_ok=True)
    for c in f.parent.glob(f"{f.stem}.guest.*"):
        c.unlink(missing_ok=True)


def release(d: Path, dirs, store: Path):
    """call before deleting song folder d. dirs: every song folder on this computer"""
    dirs = list(dirs)
    own = d / OWN
    if own.exists():
        others = _pointing_at(own, dirs, but=d)
        if others:
            store.mkdir(parents=True, exist_ok=True)
            dest = store / f"{d.name}.{uuid.uuid4().hex[:8]}.flac"
            shutil.move(str(own), str(dest))
            for o in others:
                point(o, dest)
    elif (d / REF).exists():
        t = audio_path(d)
        if t.parent == store.resolve() and t.exists() and not _pointing_at(t, dirs, but=d):
            _drop(t)


def _digest(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def dedupe(first: list[Path], rest: list[Path], log=print) -> int:
    """the same audio in several song folders: one keeps it, the others point at it. Folders in
    `first` keep theirs before any in `rest`. Returns the bytes freed."""
    groups: dict[tuple, list[Path]] = defaultdict(list)
    for d in [*first, *rest]:
        own = d / OWN
        if own.exists():
            groups[(d.name, own.stat().st_size)].append(d)
    freed = 0
    for (_, size), ds in groups.items():
        if len(ds) < 2:
            continue
        by: dict[str, list[Path]] = defaultdict(list)
        for d in ds:
            by[_digest(d / OWN)].append(d)
        for same in by.values():
            keep = same[0]
            for d in same[1:]:
                point(d, keep / OWN)
                freed += size
                log(f"[audio] {d.parent.parent.name}/{d.name} -> {keep}")
    return freed
