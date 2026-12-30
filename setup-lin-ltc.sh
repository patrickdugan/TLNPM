#!/bin/bash
set -euo pipefail
umask 077

# Print a message to the user
echo "Starting setup for TradeLayer environment..."

# Install npm dependencies (for the NPM package)
echo "Installing NPM dependencies..."
npm install

APP_DIR="${APP_DIR:-/path/to/your/project/node_modules/tradelayer}"
RPC_USER="${RPC_USER:-tradelayer}"
if [[ -z "${RPC_PASS:-}" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    RPC_PASS="$(openssl rand -hex 24)"
  else
    RPC_PASS="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
fi

# write the .env for client.js bootstrap (owner-readable only)
mkdir -p "$APP_DIR"
cat > "$APP_DIR/.env" <<EOF
CHAIN=LTC
RPC_HOST=127.0.0.1
RPC_PORT=9332
RPC_USER=$RPC_USER
RPC_PASS=$RPC_PASS
AUTODETECT=0
TIMEOUT_MS=60000
EOF
chmod 600 "$APP_DIR/.env"

echo ".env written to $APP_DIR/.env (mode 0600)"

# Fetch litecoind binaries from official Litecoin site
echo "Fetching litecoind binaries..."
LITECOIN_VERSION=0.21.3
wget "https://download.litecoin.org/litecoin-${LITECOIN_VERSION}/linux/litecoin-${LITECOIN_VERSION}-x86_64-linux-gnu.tar.gz"

# Extract the downloaded binaries
echo "Extracting litecoind binaries..."
tar -xzf "litecoin-${LITECOIN_VERSION}-x86_64-linux-gnu.tar.gz"
mv "litecoin-${LITECOIN_VERSION}" "$HOME/litecoin"

# Check if litecoin.conf exists, if not create it with restrictive permissions
LITECOIN_CONF_DIR="$HOME/.litecoin"
LITECOIN_CONF_FILE="$LITECOIN_CONF_DIR/litecoin.conf"
mkdir -p "$LITECOIN_CONF_DIR"
chmod 700 "$LITECOIN_CONF_DIR"

echo "Checking for litecoin.conf at: $LITECOIN_CONF_FILE"

if [ ! -f "$LITECOIN_CONF_FILE" ]; then
    echo "Creating litecoin.conf file..."
    cat > "$LITECOIN_CONF_FILE" <<EOF
rpcuser=$RPC_USER
rpcpassword=$RPC_PASS
rpcallowip=127.0.0.1
rpcbind=127.0.0.1
testnet=1
txindex=1
[test]
rpcport=19332
[main]
rpcport=9332
EOF
    chmod 600 "$LITECOIN_CONF_FILE"
    echo "litecoin.conf created successfully (mode 0600)."
else
    echo "litecoin.conf already exists."
fi

# Clone the TradeLayer.js repository if it doesn't exist
echo "Checking for TradeLayer.js directory..."
if [ ! -d "tradelayer.js" ]; then
    echo "Cloning TradeLayer.js repository..."
    git clone https://github.com/patrickdugan/tradelayer.js.git
else
    echo "TradeLayer.js directory already exists."
fi

# Navigate to the TradeLayer directory
cd tradelayer.js

# Check out the dtf-UTXO branch
echo "Checking out the dtf-UTXO branch..."
git checkout dtf-UTXO

# Run npm install in the TradeLayer.js directory
echo "Installing NPM dependencies for TradeLayer.js..."
npm install

# Run npm dedupe for the TradeLayer.js directory
echo "Removing redundant lib for TradeLayer.js..."
npm uninstall bitcore-lib-ltc || true


# Start litecoind reading credentials from litecoin.conf (not CLI args)
echo "Starting litecoind..."
"$HOME/litecoin/bin/litecoind" -daemon -server -testnet -conf="$LITECOIN_CONF_FILE"

# Function to check if litecoind is ready
check_litecoind() {
    while true; do
        sleep 10  # Wait before checking again
        if "$HOME/litecoin/bin/litecoin-cli" -testnet -conf="$LITECOIN_CONF_FILE" getblockchaininfo >/dev/null 2>&1; then
            echo "litecoind is ready."
            break
        else
            echo "Waiting for litecoind to initialize..."
        fi
    done
}

# Wait for litecoind to be ready
check_litecoind

# Check if the wallet exists, if not create a new wallet
WALLET_NAME="${WALLET_NAME:-mywallet}"
WALLET_FILE="$HOME/.litecoin/$WALLET_NAME"

echo "Checking for existing wallet at: $WALLET_FILE"
if [ ! -f "$WALLET_FILE" ]; then
    echo "Creating new wallet..."
    "$HOME/litecoin/bin/litecoin-cli" -testnet -conf="$LITECOIN_CONF_FILE" createwallet "$WALLET_NAME"
else
    echo "Wallet already exists, loading wallet..."
    "$HOME/litecoin/bin/litecoin-cli" -testnet -conf="$LITECOIN_CONF_FILE" loadwallet "$WALLET_NAME"
fi

# Create a wallet address
echo "Creating wallet address..."
address=$("$HOME/litecoin/bin/litecoin-cli" -testnet -conf="$LITECOIN_CONF_FILE" -rpcwallet="$WALLET_NAME" getnewaddress)
echo "Wallet address created: $address"

# Build TradeLayer API
echo "Building TradeLayer API..."
cd src
npm install  # Ensure dependencies are installed
cd ..

echo "Setup complete!"
