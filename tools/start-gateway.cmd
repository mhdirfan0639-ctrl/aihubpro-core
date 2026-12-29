@echo off
title 1 - AIHubPro GATEWAY (port 3001)
cd /d "%~dp0..\..\gateway\freellmapi"
node server\dist\index.js
echo.
echo The gateway has stopped. Press any key to close this window.
pause >nul
