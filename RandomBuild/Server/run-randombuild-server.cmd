@echo off
setlocal
cd /d "D:\RandomBuild"
"C:\Program Files\nodejs\node.exe" "D:\RandomBuild\Server\server.js" >> "D:\RandomBuild\Server\server-autostart.log" 2>&1
