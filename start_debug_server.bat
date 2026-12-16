@echo off
chcp 65001 >nul

REM NOTE: Keep all logic lines ASCII-only. After chcp 65001, cmd mis-parses
REM if/goto/blocks near UTF-8 Chinese text. Chinese messages live in python_missing.txt.

set "PYOK=1"
python --version >nul 2>nul || set "PYOK="

if not defined PYOK type "%~dp0python_missing.txt"
if defined PYOK python debug_server.py

echo.
echo === 全部執行完畢，按任意鍵關閉視窗 ===
pause >nul
