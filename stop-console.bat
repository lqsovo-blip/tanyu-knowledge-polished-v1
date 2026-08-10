@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo 正在停止服务控制台与业务服务...

REM 优先通过管理 API 停止业务服务
powershell -NoProfile -Command ^
  "try { Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:9888/api/server/stop' -ContentType 'application/json' -Body '{}' | Out-Null; Write-Host '业务服务: 已请求停止' } catch { Write-Host '业务服务: 管理端不可用，改为按进程清理' }"

REM 结束业务进程
powershell -NoProfile -Command ^
  "Get-CimInstance Win32_Process -Filter \"name = 'node.exe'\" | Where-Object { $_.CommandLine -match 'tanyu_polish_server\\.mjs' } | ForEach-Object { Write-Host ('kill business PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

REM 结束管理端进程
powershell -NoProfile -Command ^
  "Get-CimInstance Win32_Process -Filter \"name = 'node.exe'\" | Where-Object { $_.CommandLine -match 'server_manager\\.mjs' } | ForEach-Object { Write-Host ('kill manager PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

if exist "work\logs\tanyu_server.pid" del /f /q "work\logs\tanyu_server.pid" >nul 2>nul
if exist "work\logs\manager.pid" del /f /q "work\logs\manager.pid" >nul 2>nul

echo 完成。
timeout /t 2 >nul
exit /b 0
