@echo off
cd /d "%~dp0"
echo Starting CommitLens on http://127.0.0.1:7317 ...
start "" http://127.0.0.1:7317
node server.js
echo.
echo Server stopped. Press any key to close.
pause >nul
