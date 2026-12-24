@echo off
chcp 65001 >nul
rem Arctura Writer 一键启动：先启动服务，再打开浏览器
cd /d "%~dp0"
if not defined PORT set "PORT=5178"
powershell.exe -NoProfile -Command "try { $p = [int]$env:PORT; if ($p -lt 0 -or $p -gt 65535) { throw 'PORT 必须在 0 到 65535 之间' }; $l = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq $p }); if ($l.Count -gt 0) { Write-Host ('端口 ' + $p + ' 已被进程 ' + (($l.OwningProcess | Select-Object -Unique) -join ', ') + ' 占用。'); exit 1 }; exit 0 } catch { Write-Error ('端口检查失败：' + $_.Exception.Message); exit 2 }"
if errorlevel 1 (
 echo 端口被占用或端口检查失败，请查看上方提示。确认占用后请先保存编辑，再停止旧服务并重新启动；不会自动终止进程。
 pause
 exit /b 1
)
set "NODE_EXECUTABLE="
if exist "%~dp0runtime\node.exe" (
 set "NODE_EXECUTABLE=%~dp0runtime\node.exe"
 set "NODE_SOURCE=内置 Node.js"
) else (
 where node.exe >nul 2>nul
 if not errorlevel 1 (
  set "NODE_EXECUTABLE=node.exe"
  set "NODE_SOURCE=系统 Node.js"
 ) else (
  echo 未找到 Node.js。请安装 Node.js，或确保 runtime\node.exe 已随项目提供。
  pause
  exit /b 1
 )
)
echo 使用%NODE_SOURCE%：%NODE_EXECUTABLE%
"%NODE_EXECUTABLE%" "%~dp0server.js" --open-browser
if errorlevel 1 pause