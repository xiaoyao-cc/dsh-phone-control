@echo off
chcp 65001 >nul
title DSH 手机访问服务
cd /d "%~dp0"
echo ============================================
echo   DeepSeek Harness 手机访问服务
echo   手机浏览器打开: http://192.168.130.135:8080/
echo   关闭本窗口即停止服务
echo ============================================
echo.
node "%~dp0dsh-mobile-server.mjs"
echo.
echo 服务已退出。
pause
