@echo off
chcp 65001 >nul
echo [STEMRUSH] Phone mode: phones on the same Wi-Fi can open the game.
echo            If Windows Firewall asks, allow "Private networks".
call "%~dp0run.bat" --lan
