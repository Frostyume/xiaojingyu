@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0.." || exit /b 1
rem Audio probe paths are machine-specific: keep them in start.local.bat (gitignored).
if exist "%~dp0..\start.local.bat" call "%~dp0..\start.local.bat"
if not exist "config.json" (
    echo [%date% %time%] config.json not found.
    echo.
    echo   copy config.example.json config.json
    echo   then fill in ownerQQ, allow lists and the SnowLuma addresses.
    echo.
    echo The bridge will not start until config.json exists.
    pause
    exit /b 1
)
rem Abort if the state or configuration protection check failed.
node tools\harden-acl.mjs --quiet
if errorlevel 1 exit /b 1
node tools\ensure-tts.mjs
node tools\ensure-breeze-tunnel.mjs
set "QQ_BRIDGE_GUARDED=1"
:loop
node app\whale.js
set code=%errorlevel%
if "%code%"=="3" (
    echo Storage protection failed. Check file permissions, state, job outcomes and backups before retrying.
    exit /b 3
)
if "%code%"=="2" (
    echo [%date% %time%] instance lock unavailable. Exiting.
    pause
    exit /b 2
)
echo [%date% %time%] bridge exited (code %code%), restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
