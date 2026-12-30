const litecore = require('bitcore-lib-ltc');
const Encode = require('./tradelayer.js/src/txEncoder.js');
const { buildLitecoinTransaction, buildTokenTradeTransaction, buildFuturesTransaction, getUTXOFromCommit, signPsbtRawTx } = require('./litecoreTxBuilder');
const WalletListener = require('./tradelayer.js/src/walletInterface.js');
const util = require('util');
const BigNumber = require('bignumber.js');
const { verifySellerPsbt, isEvenHex } = require('./psbtGuard');

class SellSwapper {
    constructor(typeTrade, tradeInfo, sellerInfo, buyerInfo, client, socket,test,tradeUUID) {
        this.typeTrade = typeTrade;
        this.tradeInfo = tradeInfo;
        this.sellerInfo = sellerInfo;
        this.buyerInfo = buyerInfo;
        this.myInfo = sellerInfo
        this.cpInfo = buyerInfo
        this.socket = socket;
        this.client = client;
        this.test = test
        this.multySigChannelData = null;
        this.tradeStartTime = Date.now();
        this.tradeUUID = tradeUUID;
        this._commitUtxo = null;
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

        this.handleOnEvents();
        this.onReady();
        this.initTrade();
    }

    logTime(stage) {
        const currentTime = Date.now();
        console.log(`Time taken for ${stage}: ${currentTime - this.tradeStartTime} ms`);
    }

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


    removePreviousListeners() {
        const eventName = `${this.cpInfo.socketId}::swap`;
        if (this._swapHandler && typeof this.socket?.off === 'function') {
            this.socket.off(eventName, this._swapHandler);
            this._swapHandler = null;
        } else if (typeof this.socket?.removeAllListeners === 'function') {
            this.socket.removeAllListeners(eventName);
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
        const eventName = `${this.buyerInfo.socketId}::swap`;
        this._swapHandler = async (eventData) => {
            if (!eventData || typeof eventData !== 'object') return;
            const { socketId, data } = eventData;
            if (socketId !== this.buyerInfo?.socketId) {
                return;
            }
            const incomingUuid = eventData.tradeUUID ?? eventData.data?.tradeUUID;
            if (this.tradeUUID && incomingUuid !== undefined && incomingUuid !== this.tradeUUID) {
                return;
            }
            switch (eventData.eventName) {
                case 'BUYER:STEP2':
                    await this.onStep2(socketId, data);
                    break;
                case 'BUYER:STEP4': {
                    const psbtHex = data?.psbtHex ?? eventData.psbtHex;
                    const commitTxId = data?.commitTxId ?? eventData.commitTxId;
                    await this.onStep4(socketId, psbtHex, commitTxId);
                    break;
                }
                case 'BUYER:STEP6':
                    await this.onStep6(socketId, data);
                    break;
                default:
                    break;
            }
        };
        this.socket.on(eventName, this._swapHandler);
    }

    async initTrade() {
        try {
            let pubKeys = [this.sellerInfo.keypair.pubkey, this.buyerInfo.keypair.pubkey];
              if (this.typeTrade === 'SPOT' && this.tradeInfo?.props && 'propIdDesired' in this.tradeInfo.props){
                let { propIdDesired, propIdForSale } = this.tradeInfo.props;
                if(propIdDesired==0||propIdForSale==0){
                     pubKeys = [this.buyerInfo.keypair.pubkey,this.sellerInfo.keypair.pubkey];
                }
              }
            const multisigAddress = await this.addMultisigAddressAsync(2, pubKeys);
            this.multySigChannelData = multisigAddress;

            const validateMS = await this.validateAddress(multisigAddress.address.toString());
            if (!validateMS || validateMS.error || !validateMS.isvalid) throw new Error(`Multisig address validation failed`);

            this.multySigChannelData = {
                address: multisigAddress.address.toString(),
                redeemScript: multisigAddress.redeemScript.toString(),
                scriptPubKey: validateMS.scriptPubKey
            };
            const swapEvent = {
                eventName: 'SELLER:STEP1',
                socketId: this.myInfo.socketId,
                tradeUUID: this.tradeUUID,
                data: this.multySigChannelData
            };
            this.socket.emit(`${this.myInfo.socketId}::swap`, swapEvent);
        } catch (error) {
            console.error(`InitTrade Error: ${error.message}`);
            this.terminateTrade(`InitTrade: ${error.message}`);
        }
    }

    async onStep2(cpId) {
      this.logTime('Step 2 Start');
      try {
      // --- basic guards ---
      if (!this.multySigChannelData?.address) {
        throw new Error(`No Multisig Address`);
      }
      if (cpId !== this.buyerInfo?.socketId) {
        throw new Error(`Connection Error`);
      }

      // --- extract trade props; support SPOT (propIdDesired/amountDesired) and FUTURES (collateral/initMargin) ---
      const tprops = this.tradeInfo?.props ?? {};
      const isFutures = ('collateral' in tprops) || ('initMargin' in tprops);

      // SPOT defaults (original names)
      const propIdForSale = tprops.propIdForSale ?? tprops.propertyId ?? 0;
      const amountDesired = tprops.amountForSale ?? tprops.amount ?? 0;
      const transfer     = !!(tprops.transfer ?? false);

      // FUTURES defaults (desktop parity)
      const collateral = tprops.collateral ?? 0;
      const initMargin = tprops.initMargin ?? 0;

      // --- Column A/B detection (use RPC if available; otherwise default 'A') ---
      let isColumnA = true;
      try {
        if (typeof WalletListener?.getColumn === 'function') {
          const col = await WalletListener.getColumn(
            this.sellerInfo?.keypair?.address,
            this.buyerInfo?.keypair?.address
          );
          const tag = col?.data ?? col;
          isColumnA = (tag === 'A');
        } else {
          isColumnA = true;
        }
      } catch (_) {
        isColumnA = true;
      }

      // --- build TL payload (commit/transfer; spot vs futures) ---
      let payload;
      if (transfer) {
        const propertyId = isFutures ? collateral : propIdForSale;
        const amount     = isFutures ? initMargin : amountDesired;

        payload = Encode.encodeTransfer({
          propertyId,
          amount,
          isColumnA,
          destinationAddr: this.multySigChannelData.address,
        });
      } else {
        const propertyId = isFutures ? collateral : propIdForSale;
        const amount     = isFutures ? initMargin : amountDesired;

        payload = Encode.encodeCommit({
          amount,
          propertyId,
          channelAddress: this.multySigChannelData.address,
        });
      }

      // --- UTXO selection (largest-first) ---
      const utxos = await this.listUnspentAsync(0, 999999, [this.sellerInfo.keypair.address]) ?? [];
      if (!Array.isArray(utxos) || utxos.length === 0) {
        throw new Error('No UTXOs found for seller');
      }

      const sortedUTXOs = utxos.slice().sort((a, b) =>
        new BigNumber(b?.amount ?? 0).comparedTo(new BigNumber(a?.amount ?? 0))
      );

      const largestUtxo = sortedUTXOs[0];
      if (!largestUtxo?.txid) {
        throw new Error('Invalid UTXO returned for seller');
      }

      const commitUTXOs = [{
        txid:         largestUtxo?.txid ?? largestUtxo?.txId,
        vout:         largestUtxo?.vout ?? largestUtxo?.n ?? 0,
        scriptPubKey: largestUtxo?.scriptPubKey,
        amount:       largestUtxo?.amount
      }];

      // --- OP_RETURN payload hex ---
      const hexPayload = Buffer.from(payload ?? '', 'utf8').toString('hex');

      // --- inputs/outputs ---
      const _insForRawTx = commitUTXOs.map(({ txid, vout }) => ({ txid, vout }));

      const dust = new BigNumber('0.000056');
      const feeSats = new BigNumber('0.000030');
      const changeBn = new BigNumber(largestUtxo?.amount ?? 0).minus(dust).minus(feeSats);
      if (!changeBn.isFinite() || changeBn.lte(0)) {
        throw new Error('Insufficient UTXO for dust+fee');
      }
      const change = Number(changeBn.toFixed(8));

      const _outsForRawTx = [
        { [this.multySigChannelData.address]: Number(dust.toFixed(8)) },
        { [this.myInfo.keypair.address]: change },
        { data: hexPayload }
      ];

      // --- create / decode / sign (wallet RPC, never dumping WIF) / send ---
      const crtRes = await this.createRawTransactionAsync(_insForRawTx, _outsForRawTx);
      const decoded = await this.decoderawtransactionAsync(crtRes);

      const signRes = await this.signrawtransactionwithwalletAsync(crtRes);
      if (!signRes || !signRes.complete || !signRes.hex) {
        throw new Error('Wallet failed to sign commit transaction');
      }

      const sendRes = await this.sendrawtransactionAsync(signRes.hex);
      if (typeof sendRes !== 'string' || !sendRes) {
        throw new Error('Failed to broadcast commit transaction');
      }

      // --- locate the actual channel vout by address ---
      const voutArr = decoded?.vout ?? [];
      const channelOut = voutArr.find(o =>
        o?.scriptPubKey?.address === this.multySigChannelData?.address ||
        o?.scriptPubKey?.addresses?.[0] === this.multySigChannelData?.address
      ) || voutArr.find(o => o?.scriptPubKey?.asm?.includes(this.multySigChannelData?.address));

      if (!channelOut) {
        throw new Error('No matching vout for commit UTXO');
      }

      const utxoData = {
        amount:       channelOut.value ?? Number(dust.toFixed(8)),
        vout:         channelOut.n ?? 0,
        txid:         sendRes,
        scriptPubKey: this.multySigChannelData.scriptPubKey,
        redeemScript: this.multySigChannelData.redeemScript,
      };
      this._commitUtxo = utxoData;

      const swapEvent = {
        eventName: 'SELLER:STEP3',
        socketId: this.myInfo.socketId,
        tradeUUID: this.tradeUUID,
        data: utxoData
      };
      this.socket.emit(`${this.sellerInfo.socketId}::swap`, swapEvent);
      } catch (error) {
        console.error(`Step 2 Error: ${error?.message || error}`);
        this.terminateTrade(`Step 2: ${error?.message || error}`);
      }
    }

    async onStep4(cpId, psbtHex, commitTxId /* optional: only provided on token-channel flows */) {
      this.logTime('Step 4 Start');
      if (this._step4InFlight) return;
      this._step4InFlight = true;
      try {
        // 1) basic sanity & state ordering
        if (cpId !== this.buyerInfo?.socketId) throw new Error('Connection Error');
        if (!psbtHex || typeof psbtHex !== 'string') throw new Error('Missing PSBT Hex');
        if (!this._commitUtxo) throw new Error('Unexpected Step 4 before Step 2 commit UTXO');

        // 2) anti-RBF check on counterparty commit tx when supplied
        if (commitTxId) {
          if (!isEvenHex(commitTxId) || commitTxId.length !== 64) {
            throw new Error('Invalid commitTxId format');
          }
          const res = await this.getRawTransactionAsync(commitTxId, true);
          const vins = res?.vin;
          if (!Array.isArray(vins) || vins.length === 0) throw new Error('vin missing');

          // BIP-125: any sequence < 0xFFFFFFFE signals opt-in RBF
          const isRbf = vins.some(v => {
            const seq = (v?.sequence ?? 0xffffffff) >>> 0;
            return seq < 0xfffffffe;
          });
          if (isRbf) throw new Error('RBF-enabled commit tx detected; aborting.');
        }

        // 3) Verify untrusted buyer-constructed PSBT BEFORE signing (prevent blind-signing wallet drain)
        const sellerAddr = this.sellerInfo?.keypair?.address;
        const [sellerUtxos, sellerAddrInfo] = await Promise.all([
          this.listUnspentAsync(0, 999999, sellerAddr ? [sellerAddr] : []).catch(() => []),
          sellerAddr ? this.validateAddress(sellerAddr).catch(() => null) : Promise.resolve(null),
        ]);

        const forbiddenOutpoints = (Array.isArray(sellerUtxos) ? sellerUtxos : [])
          .filter(u => !(u.txid === this._commitUtxo.txid && u.vout === this._commitUtxo.vout))
          .map(u => ({ txid: u.txid, vout: u.vout }));
        const forbiddenScripts = sellerAddrInfo?.scriptPubKey ? [sellerAddrInfo.scriptPubKey] : [];

        // If this is a SPOT trade where seller expects LTC (propIdDesired === 0), enforce minimum payout
        const tprops = this.tradeInfo?.props ?? {};
        let minSellerPayoutSats = 0n;
        if (this.typeTrade === 'SPOT' && tprops.propIdDesired === 0 && tprops.amountDesired !== undefined) {
          const expectedBn = new BigNumber(tprops.amountDesired);
          if (expectedBn.isFinite() && expectedBn.gt(0)) {
            minSellerPayoutSats = BigInt(expectedBn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).toFixed(0));
          }
        }

        verifySellerPsbt({
          psbtHex,
          expectedCommitUtxo: this._commitUtxo,
          forbiddenOutpoints,
          forbiddenScripts,
          expectedOpReturnPrefixHex: '746c',
          minSellerPayoutSats,
          sellerScriptPubKeyHex: sellerAddrInfo?.scriptPubKey || null,
        });

        // 4) Sign PSBT via node walletprocesspsbt RPC — never dump private key WIF
        const network = this.test ? 'LTCTEST' : 'LTC';
        const signRes = await signPsbtRawTx({ network, psbtHex }, this.client);
        if (!signRes?.data?.psbtHex) throw new Error(signRes?.error || 'Failed to sign the PSBT');

        if (signRes.data.isFinished) {
            const sentTx = await this.sendTxWithSpecRetry(signRes.data.hex);
            if (!sentTx || sentTx.error) {
                throw new Error(sentTx?.error || 'Failed to broadcast finalized transaction');
            }
            const data = { txid: sentTx, seller: true, trade: this.tradeInfo };
            this.logTime('Tx Broadcast');
            this.socket.emit(`${this.sellerInfo.socketId}::complete`, data);
            this.removePreviousListeners();
            if (typeof this.readyRes === 'function') {
                this.readyRes({ data });
            }
            return;
        }
        // 5) hand signed PSBT back to buyer for finalization/broadcast
        const swapEvent = {
          eventName: 'SELLER:STEP5',
          socketId:  this.myInfo.socketId,
          tradeUUID: this.tradeUUID,
          data:      signRes.data.psbtHex
        };
        this.socket.emit(`${this.sellerInfo.socketId}::swap`, swapEvent);
      } catch (error) {
        console.error(`Step 4 Error: ${error?.message || error}`);
        this.terminateTrade(`Step 4: ${error?.message || error}`);
      } finally {
        this._step4InFlight = false;
      }
    }

    async onStep6(cpId, finalTx) {
        this.logTime('Step 6 Start');
        try {
            if (cpId !== this.buyerInfo?.socketId) {
                throw new Error('Connection Error: Socket ID mismatch');
            }

            const data = { txid: finalTx, seller: true, trade: this.tradeInfo };
            this.socket.emit(`${this.sellerInfo.socketId}::complete`, data);
            this.removePreviousListeners();
            if (typeof this.readyRes === 'function') {
                this.readyRes({ data });
            }
        } catch (error) {
            console.error(`Step 6 Error: ${error.message}`);
            this.terminateTrade(`Step 6: ${error.message}`);
        }
    }
}

module.exports = SellSwapper;
