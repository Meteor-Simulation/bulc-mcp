@echo off
rem BULC MCP - connection check-up (Start menu shortcut "Check connection"). ASCII only: cmd.exe reads OEM code pages.
title BULC MCP doctor
"%~dp0runtime\node.exe" "%~dp0app\build\server.js" doctor
echo.
pause
