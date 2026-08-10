@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 node，请先安装 Node.js 22+ 并加入 PATH。
  pause
  exit /b 1
)

echo.
echo ========================================
echo   探域知识库 · 服务控制台
echo   管理端: http://127.0.0.1:9888/
echo   业务端: http://127.0.0.1:8787/
echo ========================================
echo.

if not exist "work\logs" mkdir "work\logs"

REM 默认自动启动业务服务并打开浏览器；只要控制台可用
node work\server_manager.mjs --autostart --open
set EXITCODE=%ERRORLEVEL%

if not "%EXITCODE%"=="0" (
  echo.
  echo [错误] 控制台退出码: %EXITCODE%
  pause
)
exit /b %EXITCODE%
