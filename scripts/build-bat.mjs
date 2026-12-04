/**
 * 生成 启动总控台.bat
 *
 * ── Windows 批处理的编码约束（实测踩坑记录）─────────────────────────
 *  cmd.exe 读取 .bat 时按**当前活动代码页**逐行解析：
 *   · 无 BOM 的 UTF-8 脚本 → 中文按 GBK 解读 → 整篇乱码，
 *     甚至让 `rem` 注释行被当成命令执行而报错
 *   · 带 UTF-8 BOM 的脚本 → BOM 会粘在第一行命令名上，
 *     导致 `@echo off` 变成 "﻿@echo" 而找不到命令
 *  因此本文件**保持纯 ASCII**：任何系统代码页下都能正确执行，
 *  中文提示交给 node 侧输出（bat 内已 `chcp 65001`，node 的 UTF-8 输出即正确）。
 *
 * 用法：node scripts/build-bat.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const target = path.join(appDir, '启动总控台.bat');

const content = `@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
chcp 65001 >nul
title Dev Launchpad - Local Dev Server Control Panel

rem ---------------------------------------------------------------
rem  Dev Launchpad - one-click launcher
rem  Closing this window (or Ctrl+C) reclaims every managed child process.
rem ---------------------------------------------------------------

where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo   [X] Node.js not found.
    echo       Please install Node.js 18.17 or newer: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VERSION=%%v
echo.
echo   Starting Dev Launchpad  ^(Node !NODE_VERSION!^)
echo   Working directory: %CD%
echo.
node src/server.js %*
set EXIT_CODE=%ERRORLEVEL%
echo.
if not "%EXIT_CODE%"=="0" (
    echo   [!] Launchpad exited with code %EXIT_CODE%
) else (
    echo   Launchpad stopped - all managed processes have been reclaimed.
)
echo.
pause
endlocal
`;

/** CRLF 行尾；纯 ASCII + 无 BOM，避免 cmd 的编码与首行解析问题 */
fs.writeFileSync(target, content.replace(/\r?\n/g, '\r\n'), { encoding: 'ascii' });
console.log(`已生成：${target}`);
console.log(`字节数：${fs.statSync(target).size}`);
