@echo off
title Visual Chat - keep this window open
cd /d "%~dp0"
if not exist node_modules call npm install
node cli.mjs %*
pause
