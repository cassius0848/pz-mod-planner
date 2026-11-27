@echo off
setlocal
set "PROJECT=%~dp0"
set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" (
 start "" "%PROJECT%portable\planner.html"
 exit /b
)
start "" "%BROWSER%" --no-first-run --disable-background-networking --disable-sync --user-data-dir="%PROJECT%cache\browser" --app="file:///%PROJECT:\=/%portable/planner.html"
