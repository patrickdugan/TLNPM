#!/bin/bash
set -euo pipefail
umask 077

########################################
# CONFIG — override via environment or edit for your machine
########################################
PROJECT_ROOT="${PROJECT_ROOT:-/path/to/your/project}"         # <- set to your project root
APP_DIR="$PROJECT_ROOT/node_modules/tradelayer"
BTC_VERSION="${BTC_VERSION:-22.0}"                            # Taproot-capable old-but-stable release
NETWORK="${NETWORK:-bitcoin-mainnet}"                         # bitcoin-mainnet | bitcoin-testnet

# RPC creds (generated randomly if RPC_PASS is not provided in environment)
RPC_USER="${RPC_USER:-tradelayer}"
if [[ -z "${RPC_PASS:-}" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    RPC_PASS="$(openssl rand -hex 24)"
  else
    RPC_PASS="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
fi

# Validate credentials & wallet name against newline/control injection
for _v in "$RPC_USER" "$RPC_PASS" "${WALLET_NAME:-mywallet}"; do
  if [[ "$_v" == *$'\n'* || "$_v" == *$'\r'* ]]; then
    echo "Error: Configuration values must not contain newline characters." >&2
    exit 1
  fi
done

# Wallet name (created if missing)
WALLET_NAME="${WALLET_NAME:-mywallet}"

########################################
# Derived settings (do not edit)
########################################
if [[ "$NETWORK" == "bitcoin-testnet" ]]; then
  IS_TESTNET=1
  RPC_PORT=18332
  NET_FLAG="-testnet"
  CONF_SECTION="[test]"
else
  IS_TESTNET=0
  RPC_PORT=8332
  NET_FLAG=""
  CONF_SECTION="[main]"
fi

DATADIR="$HOME/.bitcoin"
BITCOIN_CONF="$DATADIR/bitcoin.conf"
BITCOIN_URL="https://bitcoincore.org/bin/bitcoin-core-$BTC_VERSION/bitcoin-$BTC_VERSION-x86_64-linux-gnu.tar.gz"
PKG_TAR="bitcoin-$BTC_VERSION-x86_64-linux-gnu.tar.gz"
PKG_DIR="bitcoin-$BTC_VERSION"

echo "=== Starting setup for TradeLayer (Bitcoin) ==="

########################################
# 0) NPM deps (for your package / repo)
########################################
echo "Installing NPM dependencies (project root)…"
cd "$PROJECT_ROOT"
npm install

########################################
# 1) Write .env for the core module (BTC)
########################################
mkdir -p "$APP_DIR"
cat > "$APP_DIR/.env" <<EOF
CHAIN=BTC
RPC_HOST=127.0.0.1
RPC_PORT=$RPC_PORT
RPC_USER=$RPC_USER
RPC_PASS=$RPC_PASS
AUTODETECT=0
TIMEOUT_MS=60000
EOF
chmod 600 "$APP_DIR/.env"
echo ".env written to $APP_DIR/.env (mode 0600)"

########################################
# 2) Fetch & install Bitcoin Core $BTC_VERSION
########################################
echo "Fetching bitcoind binaries (v$BTC_VERSION)…"
cd "$HOME"
if [[ ! -f "$PKG_TAR" ]]; then
  wget -q "$BITCOIN_URL"
fi

echo "Extracting bitcoind…"
tar -xzf "$PKG_TAR"
sudo install -m 0755 -o root -g root "$PKG_DIR/bin/"* /usr/local/bin/
bitcoind -version

########################################
# 3) Write bitcoin.conf (simple RPC creds + prune)
########################################
echo "Configuring $BITCOIN_CONF …"
mkdir -p "$DATADIR"
chmod 700 "$DATADIR"
# Create fresh if missing; otherwise safely update keys without sed delimiter injection
if [[ ! -f "$BITCOIN_CONF" ]]; then
  cat > "$BITCOIN_CONF" <<EOF
server=1
daemon=1
prune=2000
txindex=0
dbcache=450
rpcallowip=127.0.0.1
rpcbind=127.0.0.1

rpcuser=$RPC_USER
rpcpassword=$RPC_PASS

$CONF_SECTION
rpcport=$RPC_PORT
EOF
  chmod 600 "$BITCOIN_CONF"
  echo "Created $BITCOIN_CONF (mode 0600)"
else
  TMP_CONF="$(mktemp "$DATADIR/.bitcoin.conf.XXXXXX")"
  grep -Ev '^(rpcuser|rpcpassword|rpcport)=' "$BITCOIN_CONF" > "$TMP_CONF" || true
  grep -q '^server=' "$TMP_CONF" || echo "server=1" >> "$TMP_CONF"
  grep -q '^daemon=' "$TMP_CONF" || echo "daemon=1" >> "$TMP_CONF"
  grep -q '^prune='  "$TMP_CONF" || echo "prune=2000" >> "$TMP_CONF"
  grep -q '^txindex=' "$TMP_CONF" || echo "txindex=0" >> "$TMP_CONF"
  grep -q '^dbcache=' "$TMP_CONF" || echo "dbcache=450" >> "$TMP_CONF"
  printf 'rpcuser=%s\n' "$RPC_USER" >> "$TMP_CONF"
  printf 'rpcpassword=%s\n' "$RPC_PASS" >> "$TMP_CONF"
  if ! grep -q "^\[test\]\|\[main\]" "$TMP_CONF"; then
    echo "$CONF_SECTION" >> "$TMP_CONF"
  fi
  printf 'rpcport=%s\n' "$RPC_PORT" >> "$TMP_CONF"
  chmod 600 "$TMP_CONF"
  mv "$TMP_CONF" "$BITCOIN_CONF"
  echo "Updated $BITCOIN_CONF (mode 0600)"
fi

########################################
# 4) Start bitcoind (mainnet or testnet)
########################################
echo "Starting bitcoind ($NETWORK) …"
# Stop any stray instance (ignore errors)
bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG stop >/dev/null 2>&1 || true
pkill -f bitcoind >/dev/null 2>&1 || true
sleep 2

bitcoind -conf="$BITCOIN_CONF" -daemon $NET_FLAG
sleep 3

########################################
# 5) Wait until RPC is ready
########################################
echo "Waiting for bitcoind RPC @ 127.0.0.1:$RPC_PORT …"
until bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcconnect=127.0.0.1 -rpcport="$RPC_PORT" getblockchaininfo >/dev/null 2>&1; do
  echo " … still initializing (will retry)…"
  sleep 5
done
echo "bitcoind is ready."

########################################
# 6) Create or load wallet; print address
########################################
echo "Preparing wallet: $WALLET_NAME"
# listwallets returns a JSON array of loaded wallets
if ! bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcport="$RPC_PORT" listwallets | grep -q "\"$WALLET_NAME\""; then
  # if wallet file exists on disk, load; else create
  if bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcport="$RPC_PORT" listwalletdir | grep -q "\"$WALLET_NAME\""; then
    echo "Loading existing wallet…"
    bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcport="$RPC_PORT" loadwallet "$WALLET_NAME" >/dev/null
  else
    echo "Creating new wallet…"
    bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcport="$RPC_PORT" createwallet "$WALLET_NAME" >/dev/null
  fi
fi

echo "Generating a new address…"
ADDR=$(bitcoin-cli -conf="$BITCOIN_CONF" $NET_FLAG -rpcport="$RPC_PORT" -rpcwallet="$WALLET_NAME" getnewaddress "" bech32)
echo "Wallet address: $ADDR"

########################################
# 7) TradeLayer JS setup (your repo)
########################################
cd "$PROJECT_ROOT"

if [[ ! -d "tradelayer.js" ]]; then
  echo "Cloning TradeLayer.js…"
  git clone https://github.com/patrickdugan/tradelayer.js.git
fi

cd tradelayer.js
echo "Checking out dtf-UTXO…"
git fetch --all
git checkout dtf-UTXO || true

echo "Installing TradeLayer.js deps…"
npm install
echo "Removing bitcore-lib-ltc (not needed for BTC case)…"
npm uninstall bitcore-lib-ltc || true

# Optionally build API
if [[ -d "src" ]]; then
  echo "Building TradeLayer API…"
  pushd src >/dev/null
  npm install
  popd >/dev/null
fi

echo "=== Setup complete (Bitcoin, $NETWORK) ==="
echo "RPC endpoint: http://127.0.0.1:$RPC_PORT/ (credentials stored in $BITCOIN_CONF and $APP_DIR/.env)"
echo "Wallet: $WALLET_NAME   Address: $ADDR"
