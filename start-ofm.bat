@echo off
setlocal
cd /d C:\study\ofm-standalone
"C:\node24\node.exe" packages\standalone\cli.mjs --port 18900 --data-dir C:/study/ofm-standalone-data
endlocal
