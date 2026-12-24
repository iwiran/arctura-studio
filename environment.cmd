@echo off
chcp 65001 >nul
setlocal
set "ARCTURA_STUDIO_ROOT=%~dp0"
set "NOVEL_STUDIO_ROOT=%ARCTURA_STUDIO_ROOT%"
set "ARCTURA_NODE_EXE="
if exist "%ARCTURA_STUDIO_ROOT%runtime\node.exe" (
 set "ARCTURA_NODE_EXE=%ARCTURA_STUDIO_ROOT%runtime\node.exe"
) else (
 for /f "delims=" %%I in ('where node.exe 2^>nul') do if not defined ARCTURA_NODE_EXE set "ARCTURA_NODE_EXE=%%I"
)
powershell.exe -NoProfile -Command "$f = Join-Path $env:ARCTURA_STUDIO_ROOT 'environment.ps1'; & ([ScriptBlock]::Create([IO.File]::ReadAllText($f, [Text.Encoding]::UTF8)))"
if errorlevel 1 pause
endlocal
