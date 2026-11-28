@echo off
setlocal
set "PROJECT=%~dp0"
set "PYTHONDONTWRITEBYTECODE=1"
set "TEMP=%PROJECT%cache\tmp"
set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
where pythonw.exe >nul 2>nul
if not errorlevel 1 (
 start "" pythonw.exe -B "%PROJECT%source\tools\environment_server.py"
 exit /b
)
set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" (
 start "" "%PROJECT%portable\planner.html"
 exit /b
)
start "" "%BROWSER%" --no-first-run --disable-background-networking --disable-sync --user-data-dir="%PROJECT%cache\browser" --app="file:///%PROJECT:\=/%portable/planner.html"
