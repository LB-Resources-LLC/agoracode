@echo off
cd /d "%~dp0"
node src\cli.mjs serve --port 4789 --open
pause
