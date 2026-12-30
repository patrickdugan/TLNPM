const litecore = require('bitcore-lib-ltc');
const Encode = require('./tradelayer.js/src/txEncoder.js'); // Use encoder.js for payload generation
const BigNumber = require('bignumber.js');
const { buildLitecoinTransaction, buildTokenTradeTransaction, buildFuturesTransaction, getUTXOFromCommit, signPsbtRawTx } = require('./litecoreTxBuilder');
const WalletListener = require('./tradelayer.js/src/walletInterface.js'); // Import WalletListener to use tl_getChannelColumn
const util = require('util');
const { Psbt } = require('bitcoinjs-lib');
const { extractUnsignedTxHex, verifyBuyerPsbtUnchanged } = require('./psbtGuard');

class BuySwapper {
    constructor(
        typeTrade, // New parameter for trade type ('BUY')
        tradeInfo, // Trade information
        buyerInfo, // Buyer information
        sellerInfo, // Seller information
        client, // Litecoin client or another client service
        socket, // Socket for communication
        test,
        tradeUUID
    ) {
        this.typeTrade = typeTrade;  // 'BUY' or 'SELL'
        this.tradeInfo = tradeInfo;  // Trade information (e.g., amount, price, etc.)
        this.myInfo = buyerInfo;  // Information about the buyer
        this.cpInfo = sellerInfo;  // Information about the seller
        this.socket = socket;  // Socket connection for real-time events
        this.client = client;  // Client for making RPC calls
        this.test= test        
        this.multySigChannelData = null;  // Initialize multisig channel data
        this.tradeUUID = tradeUUID;
        this._expectedUnsignedTxHex = null;
        this._readyPromise = null;
        this._readyTimeout = null;
        this._terminated = false;
 // Promisify methods for the given client
        this.getRawTransactionAsync = util.promisify(this.client.getRawTransaction.bind(this.client));
        this.getBlockDataAsync = util.promisify(this.client.getBlock.bind(this.client));
        this.createRawTransactionAsync = util.promisify(this.client.createRawTransaction.bind(this.client));
        this.listUnspentAsync = util.promisify(this.client.cmd.bind(this.client, 'listunspent'));
        this.decoderawtransactionAsync = util.promisify(this.client.cmd.bind(this.client, 'decoderawtransaction'));
        this.sendrawtransactionAsync = util.promisify(this.client.cmd.bind(this.client, 'sendrawtransaction'));
        this.validateAddress = util.promisify(this.client.cmd.bind(this.client, 'validateaddress'));
        this.getBlockCountAsync = util.promisify(this.client.cmd.bind(this.client, 'getblockcount'));
        this.addMultisigAddressAsync = util.promisify(this.client.cmd.bind(this.client, 'addmultisigaddress'));
        this.signrawtransactionwithwalletAsync = util.promisify(this.client.cmd.bind(this.client, 'signrawtransactionwithwallet'));
        this.importmultiAsync = util.promisify(client.cmd.bind(client, 'importmulti'));
        
        this.handleOnEvents();  // Set up event listeners
        this.onReady();  // Prepare for trade execution
        this.tradeStartTime = Date.now();
    }

    // Other methods for the BuySwapper class (e.g., handleOnEvents, onReady, etc.)
    onReady() {
        if (!this._readyPromise) {
            this._readyPromise = new Promise((resolve) => {
                this.readyRes = (res) => {
                    if (this._readyTimeout) {
                        clearTimeout(this._readyTimeout);
                        this._readyTimeout = null;
                    }
                    resolve(res);
                };
                // If the readyRes is not called within 60 seconds, terminate the trade
                this._readyTimeout = setTimeout(() => this.terminateTrade('Trade timed out'), 60000);
                if (typeof this._readyTimeout.unref === 'function') {
                    this._readyTimeout.unref();
                }
            });
        }
        return this._readyPromise;
    }

    logTime(stage) {
        const currentTime = Date.now();
        console.log(`Time taken for ${stage}: ${currentTime - this.tradeStartTime} ms`);
    }

    removePreviousListeners() {
        const eventName = `${this.cpInfo.socketId}::swap`;
        if (this._swapHandler && typeof this.socket?.off === 'function') {
            this.socket.off(eventName, this._swapHandler);
            this._swapHandler = null;
        } else if (typeof this.socket?.removeAllListeners === 'function') {
            this.socket.removeAllListeners(eventName);
        }
    }

    delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    async sendTxWithSpecRetry(rawTx) {
        const _sendTxWithRetry = async (rawTx, retriesLeft, ms) => {
            try {
                // Attempt to send the transaction
                const result = await this.sendrawtransactionAsync(rawTx);
                // If there's an error and retries are left, try again
                if (result.error && result.error.includes('bad-txns-inputs-missingorspent') && retriesLeft > 0) {
                    await new Promise(resolve => setTimeout(resolve, ms));
                    console.log('Retrying to send the transaction... Remaining retries:', retriesLeft);
                    return _sendTxWithRetry(rawTx, retriesLeft - 1, ms);
                }
                // If successful, return the result
                return result;
            } catch (error) {
                // If an error occurs during sendrawtransactionAsync, handle it here
                console.error('Error during transaction send:', error.message);
                if (retriesLeft > 0) {
                    console.log('Retrying after error... Remaining retries:', retriesLeft);
                    await new Promise(resolve => setTimeout(resolve, ms));
                    return _sendTxWithRetry(rawTx, retriesLeft - 1, ms);
                }
                return { error: 'Transaction failed after retries' }; // Return an error after all retries
            }
        }

        // Start the retry process with 15 retries and 800ms interval
        return _sendTxWithRetry(rawTx, 15, 1200);
    }

    async importMultisigNoRescan(address, redeemScriptHex) {
      try {
        // Build the request array (can hold multiple scripts)
        const request = [
          {
            // For P2WSH, Bitcoin/Litecoin Core typically uses the 'redeemscript' field
            // even though it's actually the "witnessScript."
            scriptPubKey: { address },   // The address to track
            redeemscript: redeemScriptHex,
            watchonly: true,
            timestamp: 'now',           // or block timestamp if you had it
          }
        ];

        // Pass options { rescan: false } to avoid a full chain rescan
        const options = { rescan: false };

        // Execute the importmulti call
        const result = await this.importmultiAsync(request, options);

        console.log('importmulti result:', result);
        // result is typically an array of objects with "success" and "warnings" fields
      } catch (err) {
        console.error('importMultisigNoRescan error:', err);
      }
    }


    terminateTrade(reason){
        if (this._terminated) return;
        this._terminated = true;
        if (this._readyTimeout) {
            clearTimeout(this._readyTimeout);
            this._readyTimeout = null;
        }
        // Emit the TERMINATE_TRADE event to the socket
        const eventData = { event: 'TERMINATE_TRADE', socketId: this.myInfo.socketId, tradeUUID: this.tradeUUID, reason };
        const tag = `${this.myInfo.socketId}::swap`;
        this.socket.emit(tag, eventData);
        this.removePreviousListeners();
        if (typeof this.readyRes === 'function') {
            this.readyRes({ error: reason });
        }
    }

    handleOnEvents() {
        this.removePreviousListeners();
        const eventName = `${this.cpInfo.socketId}::swap`;
        this._swapHandler = (eventData) => {
            if (!eventData || typeof eventData !== 'object') return;
            const { socketId, data } = eventData;
            if (socketId !== this.cpInfo?.socketId) {
                return;
            }
            const incomingUuid = eventData.tradeUUID ?? eventData.data?.tradeUUID;
            if (this.tradeUUID && incomingUuid !== undefined && incomingUuid !== this.tradeUUID) {
                return;
            }

            switch (eventData.eventName) {
                case 'SELLER:STEP1':
                    this.onStep1(socketId, data);
                    break;
                case 'SELLER:STEP3':
                    this.onStep3(socketId, data);
                    break;
                case 'SELLER:STEP5':
                    this.onStep5(socketId, data);
                    break;
                default:
                    break;
            }
        };
        this.socket.on(eventName, this._swapHandler);
    }

    // Step 1: Create multisig address and verify
    async onStep1(cpId, msData) {
        const startStep1Time = Date.now();
        try {
            if (cpId !== this.cpInfo?.socketId) {
                throw new Error('Error with p2p connection: Socket ID mismatch.');
            }
            if (!msData || typeof msData !== 'object') {
                throw new Error('Missing multisig channel data');
            }

            let pubKeys = [this.cpInfo.keypair.pubkey, this.myInfo.keypair.pubkey];
            if (this.typeTrade === 'SPOT' && this.tradeInfo?.props && 'propIdDesired' in this.tradeInfo.props) {
                const { propIdDesired, propIdForSale } = this.tradeInfo.props;
                if (propIdDesired == 0 || propIdForSale == 0) {
                    pubKeys = [this.myInfo.keypair.pubkey, this.cpInfo.keypair.pubkey];
                }
            }

            const multisigAddress = await this.addMultisigAddressAsync(2, pubKeys);
            if (!multisigAddress || !multisigAddress.address || !multisigAddress.redeemScript) {
                throw new Error('Failed to derive local 2-of-2 multisig address');
            }

            if (multisigAddress.address !== msData.address) {
                throw new Error('Multisig address mismatch');
            }

            if (multisigAddress.redeemScript !== msData.redeemScript) {
                throw new Error('Redeem script mismatch');
            }

            const validateMS = await this.validateAddress(multisigAddress.address);
            if (!validateMS || validateMS.error || !validateMS.isvalid || !validateMS.scriptPubKey) {
                throw new Error('Multisig address validation failed');
            }
            if (msData.scriptPubKey && msData.scriptPubKey !== validateMS.scriptPubKey) {
                throw new Error('Multisig scriptPubKey mismatch');
            }

            await this.importMultisigNoRescan(multisigAddress.address, multisigAddress.redeemScript);

            // Store locally verified multisig channel data only
            this.multySigChannelData = {
                address: multisigAddress.address,
                redeemScript: multisigAddress.redeemScript,
                scriptPubKey: validateMS.scriptPubKey,
            };

            const step1Time = Date.now() - startStep1Time;
            console.log(`Time taken for Step 1: ${step1Time} ms`);
            this.socket.emit(`${this.myInfo.socketId}::swap`, {
                eventName: 'BUYER:STEP2',
                socketId: this.myInfo.socketId,
                tradeUUID: this.tradeUUID,
            });
        } catch (error) {
            this.terminateTrade(`Step 1: ${error.message}`);
        }
    }

   async onStep3(cpId, commitUTXO) {
  const startStep3Time = Date.now();
  try {
    // --- guards ---
    if (cpId !== this.cpInfo?.socketId) throw new Error(`Error with p2p connection`);
    if (!this.multySigChannelData?.address) throw new Error(`Wrong Multisig Data Provided`);

    // --- block height -> expiryBlock ---
    const gbcRes = await this.getBlockCountAsync();
    if (!Number.isFinite(gbcRes)) throw new Error('Failed to get block count from Litecoin node');
    const bbData = Number(gbcRes) + 10;

    // --- normalize trade kind (SPOT / FUTURES) ---
    const ti = this.tradeInfo ?? {};
    const props = ti.props ?? {};
    const kindRaw = String(this.typeTrade || ti.type || '').toUpperCase();
    const isSpot    = (kindRaw === 'SPOT') || ('propIdDesired' in props) || ('propIdForSale' in props);
    const isFutures = (kindRaw === 'FUTURES') || ('contract_id' in ti) || ('contractId' in ti);

    if (!isSpot && !isFutures) throw new Error('Unrecognized Trade Type');

    // --- column A/B (prefer RPC if available) ---
    let isA = 1; // default A
    try {
      if (typeof WalletListener?.getColumn === 'function') {
        const col = await WalletListener.getColumn(this.myInfo?.keypair?.address, this.cpInfo?.keypair?.address);
        const tag = col?.data ?? col;
        isA = (tag === 'A') ? 1 : 0;
      }
    } catch (_) {
      // keep default isA = 1
    }

    // =========================
    // SPOT
    // =========================
    if (isSpot) {
      // safer props
      let {
        propIdDesired  = props.propertyId ?? 0,
        amountDesired  = props.amount    ?? 0,
        amountForSale  = props.amountForSale ?? 0,
        propIdForSale  = props.propIdForSale ?? 0,
        transfer       = props.transfer ?? false,
        sellerIsMaker  = props.sellerIsMaker ?? false,
      } = props;

      // LTC vs token trade
      let ltcTrade = false;
      let ltcForSale = false;
      if (propIdDesired === 0) {
        ltcTrade = true;             // buyer wants LTC -> tokens
        ltcForSale = false;
      } else if (propIdForSale === 0) {
        ltcTrade = true;             // seller offers LTC -> buyer pays tokens
        ltcForSale = true;           // <-- this was wrong in one earlier snippet
      }

      if (ltcTrade) {
        // ========== LTC <-> TOKEN (IT) ==========
        const tokenId      = ltcForSale ? propIdDesired : propIdForSale;
        const tokensSold   = ltcForSale ? amountDesired : amountForSale;
        const satsExpected = ltcForSale ? amountForSale : amountDesired;

        const payload = Encode.encodeTradeTokenForUTXO({
          propertyId:   tokenId,
          amount:       tokensSold,
          columnA:      isA === 1,     // boolean
          satsExpected,                // sats expected on-chain
          tokenOutput:  1,             // token output index preference (as in your code)
          payToAddress: 0              // same as your call surface
        });

        const network = this.test ? "LTCTEST" : "LTC";
        const buildOptions = {
          buyerKeyPair:  this.myInfo.keypair,
          sellerKeyPair: this.cpInfo.keypair,
          commitUTXOs:   [commitUTXO],
          payload,
          amount:        satsExpected,
          network
        };

        const rawHexRes = await buildLitecoinTransaction(buildOptions, this.client);
        if (!rawHexRes?.data?.psbtHex) throw new Error(`Build IT Trade: No PSBT returned`);

        // Pin unsigned tx bytes so Step 5 rejects any counterparty PSBT tampering
        this._expectedUnsignedTxHex = extractUnsignedTxHex(rawHexRes.data.psbtHex);

        const step3Time = Date.now() - startStep3Time;
        console.log(`Time taken for Step 3: ${step3Time} ms`);

        const eventData = {
          eventName: 'BUYER:STEP4',
          socketId:  this.myInfo.socketId,
          tradeUUID: this.tradeUUID,
          data: {
            psbtHex:   rawHexRes.data.psbtHex,
            commitTxId: '' // not available here; commit comes from SELLER
          },
          psbtHex:   rawHexRes.data.psbtHex,
          commitTxId: ''
        };
        this.socket.emit(`${this.myInfo.socketId}::swap`, eventData);

      } else {
        // ========== TOKEN <-> TOKEN (Channel) ==========
        // First, fund (commit or transfer) buyer-to-channel for the side they must fund:
        const commitPayload = transfer
          ? Encode.encodeTransfer({
              propertyId:      propIdDesired,
              amount:          amountDesired,
              isColumnA:       isA === 1,
              destinationAddr: this.multySigChannelData.address,
            })
          : Encode.encodeCommit({
              amount:         amountDesired,
              propertyId:     propIdDesired,
              channelAddress: this.multySigChannelData.address,
            });

        const network = this.test ? "LTCTEST" : "LTC";

        // Your NPM flow uses custom builder(s); keeping surface:
        const commitTxConfig = {
          fromKeyPair: this.myInfo.address,   // keeping your original shape
          toKeyPair:   this.cpInfo.keypair,
          payload:     commitPayload,
          network
        };

        const commitTxRes = await buildTokenTradeTransaction(commitTxConfig, this.client);
        if (!commitTxRes?.signedHex) throw new Error('Failed to sign and send the token transaction');

        // Extract UTXO from commit hex for chaining
        const utxoData = await getUTXOFromCommit(commitTxRes.signedHex, this.client);
        if (!utxoData) throw new Error('Failed to extract UTXO from commit');

        // Channel trade payload (tokens-for-tokens)
        const tradePayload = Encode.encodeTradeTokensChannel({
          propertyId1:       propIdDesired,
          propertyId2:       propIdForSale,
          amountOffered1:    amountDesired,
          amountDesired2:    amountForSale,
          columnAIsOfferer:  isA,
          expiryBlock:       bbData
        });

        const tradeOptions = {
          buyerKeyPair:  this.myInfo.address,
          sellerKeyPair: this.cpInfo.keypair,
          commitUTXOs:   [commitUTXO, utxoData],
          payload:       tradePayload,
          amount:        0,
          network
        };

        const rawHexRes = await buildTokenTradeTransaction(tradeOptions, this.client);
        if (!rawHexRes?.psbtHex) throw new Error(`Build Trade: Failed to build token trade`);

        this._expectedUnsignedTxHex = extractUnsignedTxHex(rawHexRes.psbtHex);

        const step3Time = Date.now() - startStep3Time;
        console.log(`Time taken for Step 3: ${step3Time} ms`);

        this.socket.emit(
          `${this.myInfo.socketId}::swap`,
          {
            eventName: 'BUYER:STEP4',
            socketId: this.myInfo.socketId,
            tradeUUID: this.tradeUUID,
            data: { psbtHex: rawHexRes.psbtHex, commitTxId: commitTxRes.signedHex },
            psbtHex: rawHexRes.psbtHex,
            commitTxId: commitTxRes.signedHex
          }
        );
      }

      return; // done with SPOT
    }

    // =========================
    // FUTURES
    // =========================
    if (isFutures) {
      const trade = ti; // your desktop shape puts futures fields at top-level, not in props
      const {
        contract_id,
        amount,
        price,
        initMargin = props.initMargin ?? 0,
        collateral = props.collateral ?? 0,
        transfer = props.transfer ?? false,
        sellerIsMaker = props.sellerIsMaker ?? false
      } = trade;

      // column/maker role (desktop logic)
      const columnAIsMaker = (isA === 1)
        ? (sellerIsMaker ? 1 : 0)     // seller is A
        : (!sellerIsMaker ? 1 : 0);   // seller is B

      // commit or transfer futures collateral
      const commitPayload = transfer
        ? Encode.encodeTransfer({
            propertyId:      collateral,
            amount:          initMargin,
            isColumnA:       isA === 1,
            destinationAddr: this.multySigChannelData.address,
          })
        : Encode.encodeCommit({
            propertyId:     collateral,
            amount:         initMargin,
            channelAddress: this.multySigChannelData.address,
          });

      // NPM-side: we’ll stick to your custom builders where possible
      // If you have a futures builder, call it; otherwise reuse token channel builder
      const commitTxConfig = {
        fromKeyPair: this.myInfo.address,
        toKeyPair:   this.cpInfo.keypair,
        payload:     commitPayload,
      };

      const commitTxRes = await buildFuturesTransaction
        ? await buildFuturesTransaction(commitTxConfig, this.client)
        : await buildTokenTradeTransaction(commitTxConfig, this.client);

      if (!commitTxRes?.signedHex) throw new Error('Failed to sign and send the futures commit transaction');

      const utxoData = await getUTXOFromCommit(commitTxRes.signedHex, this.client);
      if (!utxoData) throw new Error('Failed to extract UTXO from commit');

      const channelPayload = Encode.encodeTradeContractChannel({
        contractId:     contract_id ?? trade.contractId,
        amount,
        price,
        expiryBlock:    bbData,
        columnAIsSeller: isA,
        insurance:      false,
        columnAIsMaker
      });

      const network = this.test ? "LTCTEST" : "LTC";
      const futuresOptions = {
        buyerKeyPair:  this.myInfo.address,
        sellerKeyPair: this.cpInfo.keypair,
        commitUTXOs:   [commitUTXO, utxoData],
        payload:       channelPayload,
        amount:        0,
        network
      };

      const rawHexRes = await (buildFuturesTransaction
        ? buildFuturesTransaction(futuresOptions, this.client)
        : buildTokenTradeTransaction(futuresOptions, this.client));

      if (!rawHexRes?.psbtHex && !rawHexRes?.data?.psbtHex) {
        throw new Error(`Build Futures Trade: Failed to build futures trade`);
      }

      const psbtHex = rawHexRes.psbtHex ?? rawHexRes.data.psbtHex;
      this._expectedUnsignedTxHex = extractUnsignedTxHex(psbtHex);

      const step3Time = Date.now() - startStep3Time;
      console.log(`Time taken for Step 3: ${step3Time} ms`);

      this.socket.emit(`${this.myInfo.socketId}::swap`, {
        eventName:  'BUYER:STEP4',
        socketId:   this.myInfo.socketId,
        tradeUUID:  this.tradeUUID,
        data: { psbtHex, commitTxId: commitTxRes.signedHex },
        psbtHex,
        commitTxId: commitTxRes.signedHex
      });

      return;
    }

    throw new Error(`Unrecognized Trade Type: ${this.typeTrade}`);
  } catch (error) {
    const errorMessage = error?.message || 'Undefined Error';
    this.terminateTrade(`Step 3: ${errorMessage}`);
  }
}


    // Step 5: Verify counterparty-signed PSBT matches our unsigned tx, co-sign via wallet RPC, and broadcast
    async onStep5(cpId, psbtHex) {
        const startStep5Time = Date.now();
        try {
            if (cpId !== this.cpInfo?.socketId) {
                throw new Error('Error with p2p connection: Socket ID mismatch.');
            }
            if (!this._expectedUnsignedTxHex) {
                throw new Error('Unexpected Step 5 before Step 3 PSBT creation');
            }
            // Cryptographically verify counterparty did not alter inputs, outputs, amounts, or OP_RETURN
            verifyBuyerPsbtUnchanged(this._expectedUnsignedTxHex, psbtHex);

            const network = this.test ? 'LTCTEST' : 'LTC';

            // Sign via node walletprocesspsbt RPC — never dump or log private keys (WIF)
            const signedPsbt = await signPsbtRawTx({ network, psbtHex }, this.client);
            if (!signedPsbt || signedPsbt.error || !signedPsbt.data?.isFinished || !signedPsbt.data?.hex) {
                throw new Error(signedPsbt?.error || 'Failed to finalize co-signed PSBT');
            }

            const timeToCoSign = Date.now() - this.tradeStartTime;
            console.log('Cosigned trade in ' + timeToCoSign);

            const sentTx = await this.sendTxWithSpecRetry(signedPsbt.data.hex);
            if (!sentTx || sentTx.error) {
                throw new Error(sentTx?.error || 'Failed to broadcast finalized transaction');
            }

            const step5Time = Date.now() - startStep5Time;
            console.log(`Time taken for Step 5: ${step5Time} ms`);

            this.socket.emit(`${this.myInfo.socketId}::swap`, {
                eventName: 'BUYER:STEP6',
                socketId: this.myInfo.socketId,
                tradeUUID: this.tradeUUID,
                data: sentTx,
            });
            this.removePreviousListeners();
            if (typeof this.readyRes === 'function') {
                this.readyRes({ data: sentTx });
            }
        } catch (error) {
            this.terminateTrade(`Step 5: ${error.message}`);
        }
    }
}

module.exports = BuySwapper;
