@echo off
title 2 - AIHubPro CORE (port 3100)
cd /d "%~dp0.."
node src\index.mjs
echo.
echo The core has stopped. Press any key to close this window.
pause >nul
