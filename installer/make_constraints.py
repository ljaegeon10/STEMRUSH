"""Pin every package the game needs (except PyTorch) to the versions this PC runs, so a
friend's install resolves to the same, tested set. Run with the game's own Python."""
import importlib.metadata as md
import re
import sys
from pathlib import Path

from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

ROOT = Path(__file__).resolve().parent.parent
SKIP = {"torch", "torchaudio", "torchvision", "pip", "setuptools", "wheel"}
NO_DEPS = ["demucs", "openunmix", "dora-search"]   # installed with --no-deps (they ask for torchaudio)

env = default_environment()
seen: dict[str, str] = {}


def walk(req: Requirement):
    name = canonicalize_name(req.name)
    if name in SKIP or name in seen:
        return
    try:
        dist = md.distribution(req.name)
    except md.PackageNotFoundError:
        print("missing", req.name, file=sys.stderr)
        return
    seen[name] = dist.version
    for r in dist.requires or []:
        sub = Requirement(r)
        if sub.marker is not None:
            extras = req.extras or {""}
            if not any(sub.marker.evaluate(env | {"extra": e}) for e in extras):
                continue
        walk(sub)


top = [l.split("#")[0].strip() for l in (ROOT / "requirements.txt").read_text(encoding="utf-8").splitlines()]
for line in filter(None, top):
    walk(Requirement(line))
for n in NO_DEPS:
    seen[canonicalize_name(n)] = md.version(n)

out = ROOT / "installer" / "constraints.txt"
out.write_text("# made by installer/make_constraints.py from the PC this game was tested on\n"
               + "".join(f"{n}=={v}\n" for n, v in sorted(seen.items())), encoding="utf-8")
print(f"{len(seen)} packages -> {out}")
