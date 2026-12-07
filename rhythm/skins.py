"""Quaver skins (.qs files): a zip with skin.ini and pictures.

An imported skin is unpacked into data/skins/<id>/ with every path lower-cased, because Quaver
looks its files up without case ("Note-Holdend-1.png" and "note-holdend-1.png" are the same).
Only pictures and skin.ini are kept; anything else in the archive is skipped. skin.ini is parsed
once into meta.json (section and key names lower-cased) so the game can read it as JSON.
"""
from __future__ import annotations

import hashlib
import io
import json
import re
import shutil
import threading
import zipfile
from pathlib import Path, PurePosixPath

from PIL import Image

KEEP = {".png", ".jpg", ".jpeg", ".ini"}
MAX_FILES = 4000
MAX_ONE = 64 * 1024 * 1024      # one unpacked file
MAX_TOTAL = 400 * 1024 * 1024   # the whole unpacked skin
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,80}$")
PART_RE = re.compile(r"^[^<>:\"|?*\x00-\x1f]{1,120}$")


class SkinError(ValueError):
    pass


def parse_ini(text: str) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    cur = out.setdefault("", {})
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith((";", "#", "//")):
            continue
        if line.startswith("[") and "]" in line:
            cur = out.setdefault(line[1:line.index("]")].strip().lower(), {})
            continue
        if "=" in line:
            k, v = line.split("=", 1)
            cur[k.strip().lower()] = v.strip()
    return out


def _slug(s: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s[:48] or "skin"


def _clean(rel: str) -> str | None:
    """'4k/HitObjects/x.png' -> '4k/hitobjects/x.png'; None for anything that could leave the folder"""
    parts = [p for p in rel.replace("\\", "/").split("/") if p not in ("", ".")]
    if not parts or any(p == ".." or not PART_RE.match(p) or p.endswith((" ", ".")) for p in parts):
        return None
    return "/".join(parts).lower()


def import_qs(data: bytes, root: Path) -> dict:
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise SkinError("스킨 파일(.qs)을 열지 못했어요.") from None
    infos = [i for i in z.infolist() if not i.is_dir()]
    if len(infos) > MAX_FILES:
        raise SkinError("스킨 안에 파일이 너무 많아요.")
    inis = [i for i in infos if PurePosixPath(i.filename.replace("\\", "/")).name.lower() == "skin.ini"]
    if not inis:
        raise SkinError("skin.ini가 없어요. Quaver 스킨(.qs) 파일인지 확인해 주세요.")
    ini_info = min(inis, key=lambda i: i.filename.replace("\\", "/").count("/"))
    base = ini_info.filename.replace("\\", "/")
    prefix = base[: len(base) - len("skin.ini")].lower()   # the skin may sit one folder down

    picked: dict[str, zipfile.ZipInfo] = {}
    total = 0
    for i in infos:
        name = i.filename.replace("\\", "/")
        if not name.lower().startswith(prefix):
            continue
        rel = _clean(name[len(prefix):])
        if not rel or Path(rel).suffix not in KEEP:
            continue
        if i.file_size > MAX_ONE:
            raise SkinError(f"스킨 안의 파일 하나가 너무 커요: {rel}")
        total += i.file_size
        if total > MAX_TOTAL:
            raise SkinError("스킨을 풀면 너무 커요 (400MB 넘음).")
        picked[rel] = i

    ini = parse_ini(z.read(ini_info).decode("utf-8-sig", "replace"))
    general = ini.get("general", {})
    name = general.get("name") or "이름 없는 스킨"
    sid = f"{_slug(name)}-{hashlib.sha1(data).hexdigest()[:6]}"

    root.mkdir(parents=True, exist_ok=True)
    tmp = root / f".{sid}.tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    files = []
    try:
        for rel, info in sorted(picked.items()):
            dest = (tmp / rel).resolve()
            if tmp.resolve() not in dest.parents:
                continue
            with z.open(info) as src:
                blob = src.read(MAX_ONE + 1)
            if len(blob) > MAX_ONE:
                raise SkinError(f"스킨 안의 파일 하나가 너무 커요: {rel}")
            if rel.endswith(".ini"):
                if rel != "skin.ini":
                    continue
            else:
                try:   # keep only real pictures
                    with Image.open(io.BytesIO(blob)) as im:
                        im.verify()
                except Exception:  # noqa: BLE001
                    continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(blob)
            files.append(rel)
        modes = [k for k in (4, 7) if f"{k}k/hitobjects/note-hitobject-1.png" in files]
        if not modes:
            raise SkinError("이 스킨에는 4K나 7K 노트 그림이 없어요.")
        meta = {
            "id": sid, "name": name, "author": general.get("author", ""), "version": general.get("version", ""),
            "modes": modes, "preview": "steam_workshop_preview.png" if "steam_workshop_preview.png" in files else "",
            "ini": ini, "files": files,
        }
        (tmp / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        dest_dir = root / sid
        shutil.rmtree(dest_dir, ignore_errors=True)   # the same file again: replace it
        tmp.rename(dest_dir)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return summary(meta)


def summary(meta: dict) -> dict:
    return {k: meta.get(k) for k in ("id", "name", "author", "version", "modes", "preview", "by")}


def set_by(root: Path, sid: str, by: str) -> dict:
    """who put a skin in the shared folder (kept in its meta.json)"""
    p = skin_dir(root, sid) / "meta.json"
    meta = json.loads(p.read_text(encoding="utf-8"))
    meta["by"] = by
    p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return summary(meta)


def copy_skin(src_root: Path, dst_root: Path, sid: str) -> None:
    src, dst = skin_dir(src_root, sid), skin_dir(dst_root, sid)
    if not (src / "meta.json").exists():
        raise SkinError("스킨이 없어요.")
    dst_root.mkdir(parents=True, exist_ok=True)
    with _copy_lock:   # the same skin shared twice at once (a double tap) used to collide on the temp folder
        tmp = dst_root / f".{sid}.tmp"
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.copytree(src, tmp)
        shutil.rmtree(dst, ignore_errors=True)
        tmp.rename(dst)


_copy_lock = threading.Lock()


def skin_dir(root: Path, sid: str) -> Path:
    if not ID_RE.match(sid or ""):
        raise SkinError("bad skin id")
    return root / sid


def load_meta(root: Path, sid: str) -> dict | None:
    p = skin_dir(root, sid) / "meta.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


def list_skins(root: Path) -> list[dict]:
    out = []
    if root.exists():
        for d in sorted(root.iterdir()):
            if d.is_dir() and not d.name.startswith(".") and (d / "meta.json").exists():
                try:
                    out.append(summary(json.loads((d / "meta.json").read_text(encoding="utf-8"))))
                except Exception:  # noqa: BLE001
                    continue
    return sorted(out, key=lambda m: m["name"].lower())


def file_path(root: Path, sid: str, rel: str) -> Path | None:
    d = skin_dir(root, sid)
    rel = _clean(rel)
    if not rel:
        return None
    p = (d / rel).resolve()
    return p if d.resolve() in p.parents and p.is_file() else None


def delete_skin(root: Path, sid: str) -> None:
    d = skin_dir(root, sid)
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
