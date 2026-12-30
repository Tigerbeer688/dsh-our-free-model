@echo off
setlocal
cd /d C:\study\ofm-standalone

rem Bun is required by the OpenCode free lane. The user-level variable is the
rem primary source; this line makes the launcher self-contained when it is
rem absent (old profile, new machine, or a copy that lost the user env).
if not defined OUR_FREE_MODEL_BUN set "OUR_FREE_MODEL_BUN=C:\node24\node_modules\bun\bin\bun.exe"

if not exist "%OUR_FREE_MODEL_BUN%" (
  echo [start-ofm] ERROR: Bun not found at "%OUR_FREE_MODEL_BUN%"
  echo Install Bun or set OUR_FREE_MODEL_BUN to the native bun.exe path.
  exit /b 1
)

"C:\node24\node.exe" packages\standalone\cli.mjs --port 18900 --data-dir C:/study/ofm-standalone-data
exit /b %ERRORLEVEL%