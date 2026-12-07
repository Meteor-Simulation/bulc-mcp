@echo off
rem BULC MCP - register again in the AI apps found on this PC (Start menu shortcut "Reconnect AI apps").
rem Shows the planned changes and asks before writing; every changed file is backed up first.
rem ASCII only: cmd.exe reads batch files in the OEM code page.
title BULC MCP setup
if exist "%~dp0setup-result.html" del /q "%~dp0setup-result.html"
"%~dp0runtime\node.exe" "%~dp0app\build\server.js" setup --only-detected --report "%~dp0setup-result.html"
if exist "%~dp0setup-result.html" start "" "%~dp0setup-result.html"
echo.
pause
