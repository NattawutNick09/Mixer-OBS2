@echo off
echo =============================================
echo  OBS Audio Mixer - Local Server
echo =============================================
echo.
echo Starting HTTP server on port 8080...
echo.

REM Get LAN IP
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr "IPv4"') do (
    set IP=%%a
)
set IP=%IP: =%

echo =============================================
echo  Open on this PC:    http://localhost:8080
echo  Open on Mobile:     http://%IP%:8080
echo =============================================
echo.
echo Press Ctrl+C to stop the server.
echo.

python -m http.server 8080 --directory "%~dp0"
