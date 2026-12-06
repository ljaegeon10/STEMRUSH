#!/bin/bash
# STEMRUSH for Mac: installs (or updates) the program that makes the songs, then starts it.
# Songs are separated on the Mac's GPU through Metal (Apple silicon: M1 and newer).
#
#   curl -fsSL https://ljaegeon10.github.io/STEMRUSH/download/mac-install.sh | bash
#
# Puts the program in ~/STEMRUSH (your songs: ~/STEMRUSH/data, never touched by updates),
# its Python packages in ~/.stemrush/venv, and a "STEMRUSH" launcher on the Desktop that
# updates the program and starts it.
set -u

APP="$HOME/STEMRUSH"
HOME_DIR="$HOME/.stemrush"
VENV="$HOME_DIR/venv"
ZIP_URL="https://github.com/ljaegeon10/STEMRUSH/archive/refs/heads/main.zip"
SELF_URL="https://ljaegeon10.github.io/STEMRUSH/download/mac-install.sh"
PORT=8765

say() { printf '\n\033[1m[STEMRUSH]\033[0m %s\n' "$1"; }
fail() { say "$1"; echo; read -r -p "엔터를 누르면 닫혀요 " _ </dev/tty 2>/dev/null || true; exit 1; }

if [ "$(uname)" != "Darwin" ]; then fail "이 스크립트는 Mac용이에요. Windows는 페이지의 설치 파일을 받아 주세요."; fi
mkdir -p "$HOME_DIR"

# already running: just open the game
if curl -fs -m 2 "http://127.0.0.1:$PORT/api/version" >/dev/null 2>&1; then
  say "STEMRUSH가 이미 켜져 있어요. 게임 화면을 열어요."
  open "http://127.0.0.1:$PORT/static/index.html"
  exit 0
fi

# ---- Python 3.10 or newer
PY=""
for c in python3.13 python3.12 python3.11 python3.14 python3.10 \
         /opt/homebrew/bin/python3 /usr/local/bin/python3 \
         /Library/Frameworks/Python.framework/Versions/Current/bin/python3 python3; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    PY="$(command -v "$c")"; break
  fi
done
if [ -z "$PY" ]; then
  open "https://www.python.org/downloads/macos/" 2>/dev/null
  fail "파이썬 3.10 이상이 필요해요. 방금 열린 python.org에서 macOS용 파이썬을 설치한 뒤, 이 명령을 다시 붙여 넣어 주세요."
fi
say "파이썬: $("$PY" --version 2>&1) ($PY)"

# ---- the program (only its code; the songs in ~/STEMRUSH/data stay)
say "프로그램 받는 중"
TMP="$(mktemp -d)"
if curl -fsSL -m 120 "$ZIP_URL" -o "$TMP/s.zip" && unzip -q "$TMP/s.zip" -d "$TMP"; then
  SRC="$TMP/STEMRUSH-main"
  mkdir -p "$APP"
  for f in server.py window.py requirements.txt rhythm static; do
    rm -rf "${APP:?}/$f"
    cp -R "$SRC/$f" "$APP/"
  done
elif [ -f "$APP/server.py" ]; then
  say "새 버전을 받지 못했어요 (인터넷 확인). 있던 버전으로 켜요."
else
  rm -rf "$TMP"
  fail "프로그램을 받지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요."
fi
rm -rf "$TMP"

# ---- Python packages (again only when the list changed)
if [ ! -x "$VENV/bin/python" ]; then
  say "파이썬 환경 만드는 중"
  "$PY" -m venv "$VENV" || fail "파이썬 환경을 만들지 못했어요."
fi
VPY="$VENV/bin/python"
WANT="$(cat "$APP/requirements.txt"; echo "torch torchaudio demucs")"
if [ "$(cat "$HOME_DIR/installed.txt" 2>/dev/null)" != "$WANT" ]; then
  say "패키지 설치 중 (처음에는 몇 분 걸려요)"
  "$VPY" -m pip install -q --upgrade pip
  if [ "$(uname -m)" = "arm64" ]; then
    "$VPY" -m pip install -q torch torchaudio || { say "PyTorch를 설치하지 못했어요. 이번에는 간이 분리로 만들고, 다음에 켤 때 다시 설치해 볼게요."; WANT=""; }
  else
    # Intel Macs: PyTorch has no new builds for them; try, and fall back to the simple separation
    "$VPY" -m pip install -q torch torchaudio 2>/dev/null || say "인텔 Mac이라 PyTorch를 설치하지 못했어요. 간이 분리(CPU)로 만들어요."
  fi
  "$VPY" -m pip install -q -r "$APP/requirements.txt" || fail "패키지를 설치하지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요."
  "$VPY" -m pip install -q --no-deps demucs openunmix dora-search || say "Demucs를 설치하지 못했어요. 간이 분리로 만들어요."
  [ -n "$WANT" ] && printf '%s' "$WANT" > "$HOME_DIR/installed.txt"
fi

# ---- the Desktop launcher: updates, then starts
LAUNCH="$HOME/Desktop/STEMRUSH.command"
cat > "$LAUNCH" <<EOF
#!/bin/bash
# STEMRUSH: updates the program, then starts it
curl -fsSL -m 30 "$SELF_URL" -o "$HOME_DIR/mac-install.sh.new" && mv "$HOME_DIR/mac-install.sh.new" "$HOME_DIR/mac-install.sh"
exec bash "$HOME_DIR/mac-install.sh"
EOF
chmod +x "$LAUNCH"
curl -fsSL -m 30 "$SELF_URL" -o "$HOME_DIR/mac-install.sh" 2>/dev/null || true

# ---- start (Metal: the operations it lacks fall back to the CPU)
say "STEMRUSH를 켜요. 이 창을 닫으면 꺼져요. 다음부터는 바탕화면의 STEMRUSH를 더블클릭하세요."
cd "$APP" || fail "프로그램 폴더가 없어요."
export PYTORCH_ENABLE_MPS_FALLBACK=1
exec "$VPY" server.py --port "$PORT"
