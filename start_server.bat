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
echo.

if not exist "index\col.db" (
    echo [WARN] index\col.db not found. Run: python build_index.py
    echo.
)

python server.py --host 0.0.0.0 --port 8767

echo.
echo Server stopped.
pause
