"""STEMRUSH in its own window instead of a browser tab (pywebview, on Edge WebView2 in Windows).

    python window.py http://127.0.0.1:8765/

The installed launcher (STEMRUSH.exe) starts this at once, together with the game server: the window
shows a short "starting" screen and switches to the game the moment the server answers. Closing the
window ends this process; the launcher then decides whether the server keeps running (phones joined,
a song still being made) or everything shuts down. The page's own storage (settings, records) is kept
in data/window, so it survives restarts and updates.
"""
from __future__ import annotations

import argparse
import ctypes
import os
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOAD_TIMEOUT = 30      # seconds for the window itself (WebView2) to come up before giving up
SERVER_TIMEOUT = 240   # seconds to wait for the game server; the launcher reports a failure before this
BG = "#0B0B0E"         # the game's wallpaper colour, so nothing flashes between the two screens

SPLASH = """<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>STEMRUSH</title><style>
html, body { margin: 0; height: 100%; background: radial-gradient(90% 70% at 30% 20%, #1e1f28, #0b0b0e 70%);
  color: #fff; font-family: -apple-system, "Malgun Gothic", "Segoe UI", sans-serif; cursor: default;
  user-select: none; -webkit-font-smoothing: antialiased; }
body { display: grid; place-items: center; }
main { text-align: center; }
h1 { margin: 0; font-size: 40px; font-weight: 800; letter-spacing: .14em; }
p { margin: 12px 0 0; font-size: 14px; color: rgba(235, 235, 245, .66); }
i { display: block; position: relative; width: 168px; height: 3px; margin: 22px auto 0; border-radius: 2px;
  background: rgba(255, 255, 255, .11); overflow: hidden; }
i::after { content: ""; position: absolute; inset: 0; width: 38%; border-radius: 2px; background: rgb(10, 132, 255);
  animation: run 1.1s ease-in-out infinite; }
@keyframes run { from { transform: translateX(-100%); } to { transform: translateX(265%); } }
@media (prefers-reduced-motion: reduce) { i::after { animation: none; width: 100%; opacity: .45; } }
</style></head><body><main><h1>STEMRUSH</h1><p id="msg">켜는 중이에요</p><i></i></main></body></html>"""

_direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))   # 127.0.0.1 never goes through a proxy


def server_up(url: str) -> bool:
    try:
        with _direct.open(url.rstrip("/") + "/api/version", timeout=1.5) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001 - not up yet, whatever the reason
        return False


def say(win, text: str):
    try:
        win.evaluate_js("document.getElementById('msg').textContent = %r" % text)
    except Exception:  # noqa: BLE001
        pass


def watchdog(win, url, smoke=False, on_game=False):
    """shows the game once the server answers. If WebView2 can't start, pywebview only logs it and leaves a
    blank window: exit with an error instead, so the launcher opens the game in the browser"""
    if not win.events.loaded.wait(LOAD_TIMEOUT):
        print("the window didn't come up (WebView2)", file=sys.stderr, flush=True)
        os._exit(3)
    t0, told = time.monotonic(), False
    while not on_game and not server_up(url):
        waited = time.monotonic() - t0
        if waited > SERVER_TIMEOUT:
            print("the game server didn't answer", file=sys.stderr, flush=True)
            os._exit(4)
        if waited > 12 and not told:
            told = True
            say(win, "처음 켤 때는 조금 더 걸려요")
        time.sleep(0.2)
    if not on_game:
        win.load_url(url)
    if smoke:   # --smoke: a self-test that the window works on this PC, then close
        ok = None
        for _ in range(150):
            try:
                ok = win.evaluate_js("typeof game === 'object' && document.title")
            except Exception:  # noqa: BLE001 - mid-navigation
                ok = None
            if ok:
                break
            time.sleep(0.2)
        print("window ok:", ok, "in %.1fs" % (time.monotonic() - t0), flush=True)
        win.destroy()


class Api:
    """called from the page as window.pywebview.api.*"""

    def __init__(self):
        self._win = None   # private: pywebview exposes every public attribute to the page, recursively

    def fullscreen(self):
        if self._win:
            self._win.toggle_fullscreen()

    def youtube_login(self, url: str):
        """sign in to YouTube in a window of this program: it shares the game window's cookies, so
        the music videos play with that account (Premium: no ads). The person signs in themselves."""
        import webview

        if not url.startswith("https://accounts.google.com/"):
            return
        webview.create_window("YouTube 로그인", url, width=520, height=760)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("--data", default=str(HERE / "data" / "window"))
    ap.add_argument("--icon", default=str(HERE.parent / "stemrush.ico"))
    ap.add_argument("--smoke", action="store_true", help="open, check the game runs, close")
    a = ap.parse_args()

    import webview

    if sys.platform == "win32":
        try:   # its own taskbar button and icon, not Python's
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("STEMRUSH.Game")
        except (AttributeError, OSError):
            pass
    Path(a.data).mkdir(parents=True, exist_ok=True)
    api = Api()
    # already up (a second window, a restart): straight to the game; otherwise the starting screen first
    first = {"url": a.url} if server_up(a.url) else {"html": SPLASH}
    api._win = webview.create_window(
        "STEMRUSH", js_api=api, width=1440, height=900, min_size=(900, 600),
        maximized=True, background_color=BG, text_select=False, **first,
    )
    icon = a.icon if Path(a.icon).is_file() else None
    webview.start(watchdog, (api._win, a.url, a.smoke, "url" in first), gui="edgechromium" if sys.platform == "win32" else None,
                  private_mode=False, storage_path=a.data, icon=icon)
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)   # the window is closed: don't wait for the watchdog thread still waiting on the server


if __name__ == "__main__":
    main()
