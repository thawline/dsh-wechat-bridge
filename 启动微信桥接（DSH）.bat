@echo off
chcp 65001 >nul 2>nul
cd /d "%~dp0"
title DSH - WeChat bridge

setlocal
if not defined DSH_HOME set "DSH_HOME=%USERPROFILE%\.dsh"
set "PY=%DSH_BRIDGE_PYTHON%"
if not defined PY set "PY=%DSH_HOME%\wechat-bridge-venv\Scripts\python.exe"
if not exist "%PY%" set "PY=%DSH_HOME%\wechat-bridge-runtime\python\python.exe"
if not exist "%PY%" set "PY=%~dp0..\whale-runtime\runtime\python\python.exe"

if not exist "%PY%" (
  echo.
  echo   [!] 未找到桥接环境。请在 DSH 设置里装依赖，
  echo   或将 DSH_BRIDGE_PYTHON 设为已安装依赖的 python.exe 路径。
  echo.
  pause
  exit /b 1
)

rem 代理会挡住本机 127.0.0.1 的请求，清掉
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

echo.
echo   ==========================================
echo     DSH - WeChat bridge
echo   ==========================================
echo.
echo   Need: 微信 4.x 已登录
echo   Need: DSH 已启动，并且装了 dsh-wechat-bridge 插件
echo.
echo   Press Ctrl+C to stop.
echo.
echo   ------------------------ log ------------------------

"%PY%" "%~dp0bridge\wechat_bridge.py" %*

echo.
echo Bridge exited with code %ERRORLEVEL%.
echo Log: %~dp0bridge\bridge.log
pause >nul
