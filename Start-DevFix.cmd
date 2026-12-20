@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1 || goto missing
where npm >nul 2>&1 || goto missing
set NODE_ENV=development
if not exist node_modules\.bin\vite.cmd (
  echo First run - installing locked packages...
  call npm ci --ignore-scripts --no-audit --no-fund || goto failed
)
echo Building DevFix...
call npm run build || goto failed
echo Opening DevFix locally. Keep this window open while you work.
node scripts/start-local.mjs
if errorlevel 1 goto failed
exit /b 0
:missing
echo Install Node.js 22.12+ or 24 LTS including npm, then reopen this file.
:failed
pause
exit /b 1
