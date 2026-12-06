"""Lets other computers use this PC as their STEMRUSH server, over the internet.

A Cloudflare quick tunnel (cloudflared, no account) gives an https://<random>.trycloudflare.com
address that leads to a separate port on this PC which only guests come in on. Every guest
request must start with /k/<access code>; the code is new each time sharing is turned on, and so
is the address. Nothing is open to other computers while sharing is off.
"""
from __future__ import annotations

import os
import platform
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

_CF = "https://github.com/cloudflare/cloudflared/releases/latest/download/"
_ARCH = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "amd64"
CLOUDFLARED_URL = _CF + ("cloudflared-windows-amd64.exe" if os.name == "nt"
                         else f"cloudflared-darwin-{_ARCH}.tgz" if sys.platform == "darwin"
                         else f"cloudflared-linux-{_ARCH}")
URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789"   # no 0/o, 1/l/i: easy to read out loud
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class Share:
    def __init__(self, bin_dir: Path):
        self.bin = bin_dir / ("cloudflared.exe" if os.name == "nt" else "cloudflared")
        self.guest_port = 0
        self.state = "off"      # off | starting | on | error
        self.url = ""
        self.code = ""
        self.msg = ""
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()

    def info(self) -> dict:
        return {"state": self.state, "url": self.url, "code": self.code, "msg": self.msg}

    def open_for(self, path: str) -> str | None:
        """the path a guest asked for without the /k/<code> in front, or None when it doesn't belong in"""
        if self.state not in ("starting", "on") or not self.code:
            return None
        pre = "/k/" + self.code
        if path == pre or path.startswith(pre + "/"):
            return path[len(pre):] or "/"
        return None

    def start(self, guest_port: int) -> None:
        with self.lock:
            if self.state in ("starting", "on"):
                return
            self.guest_port = guest_port
            self.state, self.url, self.msg = "starting", "", "준비하는 중"
            self.code = "".join(secrets.choice(CODE_CHARS) for _ in range(8))
        threading.Thread(target=self._run, daemon=True).start()

    def stop(self) -> None:
        with self.lock:
            p, self.proc = self.proc, None
            self.state, self.url, self.code, self.msg = "off", "", "", ""
        if p and p.poll() is None:
            try:
                p.kill()
            except OSError:
                pass

    # -------------------------------------------------------------- internals
    def _fail(self, msg: str) -> None:
        with self.lock:
            p, self.proc = self.proc, None
            self.state, self.url, self.code, self.msg = "error", "", "", msg
        if p and p.poll() is None:
            try:
                p.kill()
            except OSError:
                pass

    def _download(self) -> None:
        self.bin.parent.mkdir(parents=True, exist_ok=True)
        part = self.bin.with_suffix(".part")
        req = urllib.request.Request(CLOUDFLARED_URL, headers={"User-Agent": "STEMRUSH"})
        with urllib.request.urlopen(req, timeout=30) as r, open(part, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            got = 0
            while chunk := r.read(1 << 16):
                if self.state != "starting":
                    raise InterruptedError
                f.write(chunk)
                got += len(chunk)
                self.msg = (f"연결 프로그램(cloudflared) 받는 중 {got * 100 // total}%" if total
                            else f"연결 프로그램(cloudflared) 받는 중 {got >> 20}MB")
        if CLOUDFLARED_URL.endswith(".tgz"):   # Macs get it packed
            import tarfile
            with tarfile.open(part) as t:
                m = next(x for x in t.getmembers() if x.isfile() and os.path.basename(x.name) == "cloudflared")
                data = t.extractfile(m).read()
            part.write_bytes(data)
        if os.name != "nt":
            part.chmod(0o755)
        part.replace(self.bin)

    def _run(self) -> None:
        try:
            if not self.bin.exists():
                self._download()
            if self.state != "starting":
                return
            self.msg = "인터넷 주소 받는 중"
            p = subprocess.Popen(
                [str(self.bin), "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{self.guest_port}"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
            with self.lock:
                if self.state != "starting":
                    p.kill()
                    return
                self.proc = p
            threading.Timer(60, lambda: self.proc is p and self.state == "starting"
                            and self._fail("인터넷 주소를 받지 못했어요. 인터넷 연결을 확인하고 다시 켜 주세요.")).start()
            for line in p.stdout:
                if self.proc is not p:
                    break
                m = URL_RE.search(line)
                if m and not self.url and "api.trycloudflare.com" not in m.group(0):
                    self.url = m.group(0)
                    self.msg = "주소를 여는 중"
                if self.url and "Registered tunnel connection" in line and self.state == "starting":
                    time.sleep(2)   # a few seconds before the new address resolves everywhere
                    self.state, self.msg = "on", ""
            if self.proc is p:
                self._fail("연결이 끊겼어요. 다시 켜 주세요.")
        except InterruptedError:
            pass
        except Exception as e:  # noqa: BLE001
            if self.state == "starting":
                self._fail(f"켜지 못했어요: {e}")
