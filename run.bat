@echo off
chcp 65001 >nul
set "VENV=%USERPROFILE%\.stemrush\venv"
if not exist "%VENV%\Scripts\python.exe" (
  echo [STEMRUSH] First run: creating Python environment...
  python -m venv --system-site-packages "%VENV%"
  "%VENV%\Scripts\python.exe" -m pip install -r "%~dp0requirements.txt"
  "%VENV%\Scripts\python.exe" -m pip install --no-deps demucs openunmix dora-search
)
"%VENV%\Scripts\python.exe" "%~dp0server.py" %*
pause
