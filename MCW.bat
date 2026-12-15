@echo off
setlocal
set "ROOT=C:\Users\joshb\Amadeus\MCW"

start "MCW Backend" /D "%ROOT%\backend" cmd /k npm run dev
start "MCW Frontend" /D "%ROOT%\frontend" cmd /k npm run dev

echo Waiting for backend on http://localhost:6974 ...
set /a N=0
:wait
curl.exe -s -o nul http://localhost:6974/health
if %errorlevel%==0 goto ready
set /a N+=1
if %N% GEQ 30 goto timeout
timeout /t 1 /nobreak >nul
goto wait

:timeout
echo Backend did not start in time. Check the MCW Backend window.
goto done

:ready
start "MCW Watcher" /D "%ROOT%\watcher" cmd /k node watcher.js
echo MCW started. Open http://localhost:5173

:done
pause
