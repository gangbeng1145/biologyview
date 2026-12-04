@echo off
title Catalogue of Life - Query Server
cd /d "%~dp0"

echo ============================================================
echo  Catalogue of Life - Online Taxonomy Query Server
echo ============================================================

where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] python not found in PATH.
    echo Please install Python 3.8+ first, then run this again.
    pause
    exit /b 1
)

for /f "tokens=2" %%v in ('python --version 2^>^&1') do set PYVER=%%v
echo Python version: %PYVER%

if not exist "index\col.db" (
    echo.
    echo [WARN] index\col.db not found.
    echo        Run:  python build_index.py
    echo        The server will start but the API will report "index not built".
    echo.
)

echo Starting server ...
echo Open in browser:  http://localhost:8767
echo Press Ctrl+C to stop.
echo.

python server.py --host 0.0.0.0 --port 8767

echo.
echo Server stopped.
pause
