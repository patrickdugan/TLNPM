#!/bin/bash
set -euo pipefail
umask 077

# Check if Litecoin daemon is running
if ! pgrep litecoind > /dev/null
then
    echo "Litecoind is not running. Please start the Litecoin daemon first."
    exit 1
fi

# Create a new Litecoin address
ADDRESS=$(litecoin-cli -conf=litecoin.conf getnewaddress)

# Validate the address format before passing to CLI or writing to .env
if [[ ! "$ADDRESS" =~ ^[a-zA-Z0-9]{20,90}$ ]]; then
  echo "Error: Invalid address returned by litecoin-cli."
  exit 1
fi

# Validate the address and retrieve the public key (pubkey)
PUBKEY=$(litecoin-cli -conf=litecoin.conf validateaddress "$ADDRESS" | jq -r '.pubkey // empty')

# Check if pubkey was retrieved and is valid compressed/uncompressed secp256k1 hex
if [[ ! "$PUBKEY" =~ ^[0-9a-fA-F]{66,130}$ ]]; then
  echo "Error: Could not retrieve a valid public key. Ensure the address belongs to the local wallet."
  exit 1
fi

# Write the address and public key to the .env file with restrictive permissions
{
  printf 'USER_ADDRESS=%s\n' "$ADDRESS"
  printf 'USER_PUBKEY=%s\n' "$PUBKEY"
} > .env
chmod 600 .env

echo "Address and public key have been saved to .env"
