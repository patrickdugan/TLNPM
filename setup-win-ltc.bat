@echo off
setlocal EnableExtensions EnableDelayedExpansion

echo Starting setup for TradeLayer environment...

echo Installing NPM dependencies...
call npm install || exit /b 1

REM Change this to your actual project path
set "APP_DIR=%~dp0node_modules\tradelayer"
if not defined RPC_USER set "RPC_USER=tradelayer"
if not defined RPC_PASS (
  for /f "usebackq delims=" %%R in (`powershell -NoProfile -Command "$b = New-Object byte[] 24; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [System.BitConverter]::ToString($b).Replace('-','').ToLower()"`) do set "RPC_PASS=%%R"
)
if not defined RPC_PASS exit /b 1

if not exist "%APP_DIR%" mkdir "%APP_DIR%"

REM Write .env file
(
echo CHAIN=LTC
echo RPC_HOST=127.0.0.1
echo RPC_PORT=9332
echo RPC_USER=%RPC_USER%
echo RPC_PASS=%RPC_PASS%
echo AUTODETECT=0
echo TIMEOUT_MS=60000
) > "%APP_DIR%\.env"

echo .env written to %APP_DIR%\.env

set "LITECOIN_CONF_DIR=%APPDATA%\Litecoin"
set "LITECOIN_CONF_FILE=%LITECOIN_CONF_DIR%\litecoin.conf"

if not exist "%LITECOIN_CONF_FILE%" (
  if not exist "%LITECOIN_CONF_DIR%" mkdir "%LITECOIN_CONF_DIR%"
  (
    echo rpcuser=%RPC_USER%
    echo rpcpassword=%RPC_PASS%
    echo rpcallowip=127.0.0.1
    echo rpcbind=127.0.0.1
    echo [test]
    echo rpcport=19332
    echo [main]
    echo rpcport=9332
  ) > "%LITECOIN_CONF_FILE%"
  echo Created %LITECOIN_CONF_FILE%
) else (
  echo litecoin.conf already exists.
)

if not exist "tradelayer.js" (
  echo Cloning TradeLayer.js repository...
  git clone https://github.com/patrickdugan/tradelayer.js.git || exit /b 1
)

cd tradelayer.js
git checkout dtf-UTXO || exit /b 1

if exist "src" (
  cd src
  call npm install || exit /b 1
  cd ..
)

echo Setup complete!
endlocal
