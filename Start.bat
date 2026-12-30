@echo off
rem ===== MyBudget: double-click to start =====
rem First run: installs everything it needs, then starts.
rem Closing the program from inside the app also closes this window.
title MyBudget
cd /d "%~dp0myfinance"

if not exist "node_modules\express" goto :INSTALL
if not exist "client\dist\index.html" goto :INSTALL
where node >nul 2>&1
if errorlevel 1 goto :INSTALL
goto :RUN

:INSTALL
echo First run: installing MyBudget...
call "%~dp0myfinance\installation.bat"
if errorlevel 1 exit /b 1
rem installation.bat may have stopped early (e.g. it just installed Node.js).
if not exist "client\dist\index.html" exit /b 0

:RUN
echo Starting MyBudget...
rem The server opens its own app window.
node server\index.js
rem Keep the window open only if the server crashed, so the error can be read.
if errorlevel 1 pause
