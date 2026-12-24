@echo off
chcp 65001 >nul
setlocal
set "ARCTURA_STUDIO_ROOT=%~dp0"
set "NOVEL_STUDIO_ROOT=%ARCTURA_STUDIO_ROOT%"
powershell.exe -NoProfile -Command "$f = Join-Path $env:ARCTURA_STUDIO_ROOT 'environment.ps1'; & ([ScriptBlock]::Create([IO.File]::ReadAllText($f, [Text.Encoding]::UTF8)))"
if errorlevel 1 pause
endlocal
