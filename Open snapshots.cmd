@echo off
setlocal
set "PYTHONDONTWRITEBYTECODE=1"
set "TEMP=%~dp0cache\tmp"
set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
start "" pythonw "%~dp0source\tools\planner_snapshots.py"
