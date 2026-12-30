const litecore = require('bitcore-lib-ltc');
const util = require('util');
const BigNumber = require('bignumber.js');
const { payments, Psbt, Transaction } = require('bitcoinjs-lib');
const { ECPairFactory } = require('ecpair');
const ecc = require('tiny-secp256k1');
const ECPair = ECPairFactory(ecc);
const networks = require('./networks.js');
const minFeeLtcPerKb = 0.00002;

const NETWORKS = {
    LTCTEST: {
        messagePrefix: '\x19Litecoin Testnet Signed Message:\n',
        bech32: 'tltc',
        bip32: {
            public: 0x0436f6e1,
            private: 0x0436ef7d,
        },
        pubKeyHash: 0x6f,
        scriptHash: 0x3a,
        wif: 0xef,
    },
    LTC: {
        messagePrefix: '\x19Litecoin Signed Message:\n',
        bech32: 'ltc',
        bip32: {
            public: 0x019da462,
            private: 0x019d9cfe,
        },
        pubKeyHash: 0x30,
        scriptHash: 0x32,
        wif: 0xb0,
    },
};

const getNetworkConfig = (networkCode) => {
    if (typeof networkCode !== 'string' || !Object.prototype.hasOwnProperty.call(NETWORKS, networkCode)) {
        throw new Error(`Unsupported network code: ${networkCode}`);
    }
    return NETWORKS[networkCode];
};


const initializePromisifiedMethods = (client) => ({
    walletCreateFundedPsbtAsync: util.promisify(client.cmd.bind(client, 'walletcreatefundedpsbt')),
    createPsbtAsync: util.promisify(client.cmd.bind(client, 'createpsbt')),
    decodeRawTransactionAsync: util.promisify(client.cmd.bind(client, 'decoderawtransaction')),
    createRawTransactionAsync: util.promisify(client.cmd.bind(client, 'createrawtransaction')),
    listUnspentAsync: util.promisify(client.cmd.bind(client, 'listunspent')),
    decoderawtransactionAsync: util.promisify(client.cmd.bind(client, 'decoderawtransaction')),
    dumpprivkeyAsync: util.promisify(client.cmd.bind(client, 'dumpprivkey')),
    sendrawtransactionAsync: util.promisify(client.cmd.bind(client, 'sendrawtransaction')),
    validateAddress: util.promisify(client.cmd.bind(client, 'validateaddress')),
    getBlockCountAsync: util.promisify(client.cmd.bind(client, 'getblockcount')),
    loadWalletAsync: util.promisify(client.cmd.bind(client, 'loadwallet')),
    addMultisigAddressAsync: util.promisify(client.cmd.bind(client, 'addmultisigaddress')),
    signrawtransactionwithwalletAsync: util.promisify(client.cmd.bind(client, 'signrawtransactionwithwallet')),
    signpsbtAsync: util.promisify(client.cmd.bind(client, 'walletprocesspsbt')),
    decodepsbtAsync: util.promisify(client.cmd.bind(client, 'decodepsbt')),
    finalizeAsync: util.promisify(client.cmd.bind(client, 'finalizepsbt')),
});

function formatAmount(amt) {
  const bn = new BigNumber(amt);
  if (!bn.isFinite() || bn.isNegative()) {
    throw new RangeError(`Invalid LTC amount: ${amt}`);
  }
  // Work in integer satoshis via BigNumber to avoid IEEE-754 precision loss
  return bn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).dividedBy(1e8).toFixed(8);
}

// Functions refactored to accept `client` and use its methods
const buildLitecoinTransaction = async (txConfig, client) => {
    try {
        const {
            buyerKeyPair,
            sellerKeyPair,
            amount,
            payload,
            commitUTXOs,
            network = 'LTCTEST',
        } = txConfig;

        const amountBn = new BigNumber(amount);
        if (!amountBn.isFinite() || amountBn.isNegative()) {
            throw new RangeError(`Invalid trade amount: ${amount}`);
        }
        if (!buyerKeyPair?.address || !sellerKeyPair?.address) {
            throw new Error('Missing buyer or seller address');
        }
        if (!Array.isArray(commitUTXOs)) {
            throw new Error('commitUTXOs must be an array');
        }

        const { listUnspentAsync, createRawTransactionAsync } = initializePromisifiedMethods(client);

        const buyerAddress = buyerKeyPair.address;
        const sellerAddress = sellerKeyPair.address;

        // Fetch unspent UTXOs for the buyer
        const luRes = await listUnspentAsync();
        const _utxos = (Array.isArray(luRes) ? luRes : [])
            .map((i) => ({ ...i, pubkey: buyerKeyPair.pubkey }))
            .sort((a, b) => new BigNumber(b.amount).comparedTo(new BigNumber(a.amount)));

        const utxos = [...commitUTXOs, ..._utxos];
        const minAmountBn = new BigNumber('0.000056');
        const buyerLtcAmountBn = minAmountBn;
        const sellerLtcAmountBn = BigNumber.maximum(amountBn, minAmountBn);
        const minAmountForAllOutsBn = buyerLtcAmountBn.plus(sellerLtcAmountBn);

        const inputsRes = getEnoughInputs2(utxos, minAmountForAllOutsBn.toString());
        const { finalInputs, fee } = inputsRes;
        const inputsSumBn = finalInputs
            .map(({ amount: a }) => new BigNumber(a))
            .reduce((acc, cur) => acc.plus(cur), new BigNumber(0));
        const feeBn = new BigNumber(fee);

        const changeBuyerLtcAmountBn = inputsSumBn.minus(sellerLtcAmountBn).minus(feeBn);
        if (changeBuyerLtcAmountBn.lt(buyerLtcAmountBn)) {
            throw new Error('Insufficient funds: inputs cannot cover outputs, change dust, and fee');
        }

        const hexPayload = Buffer.from(String(payload ?? ''), 'utf8').toString('hex');
        const _insForRawTx = finalInputs.map(({ txid, vout }) => ({ txid, vout }));
        const _outsForRawTx = [
            { [buyerAddress]: formatAmount(changeBuyerLtcAmountBn) },
            { [sellerAddress]: formatAmount(sellerLtcAmountBn) },
            { data: hexPayload },
        ];

        const crtRes = await createRawTransactionAsync(_insForRawTx, _outsForRawTx);
        const finalTx = crtRes;

        const psbtHexConfig = {
            rawtx: finalTx,
            inputs: finalInputs,
        };

        const psbtHexRes = await buildPsbtViaRpc(psbtHexConfig, client, network);
        if (psbtHexRes.error) throw new Error(`buildPsbt: ${psbtHexRes.error}`);

        return { data: { rawtx: finalTx, inputs: finalInputs, psbtHex: psbtHexRes.data } };
    } catch (error) {
        console.error('Error building Litecoin transaction:', error);
        return { error: error.message || 'Error building transaction' };
    }
};

/**
 * Build a PSBT using the Litecoin Core node via walletcreatefundedpsbt,
 * then inject witnessScripts/amounts for custom P2WSH, and finally export PSBT as hex.
 *
 * @param {Object} buildPsbtOptions - { rawtx, inputs[] }
 *     rawtx: hex-encoded "template" transaction (with desired outputs).
 *     inputs: array of objects, each at least:
 *       { txid, vout, amount, scriptPubKey, witnessScript? }
 *         - 'amount' is in LTC (e.g. 0.0000546)
 *         - 'witnessScript' is optional if you have a native P2WSH 2-of-2, etc.
 * @param {Object} client - The RPC client connected to your LTC node
 * @param {String} networkCode - e.g. 'LTCTEST' or 'LTC'
 * @returns {Promise<{ data?: string, error?: string }>} PSBT in hex form
 */
async function buildPsbtViaRpc(buildPsbtOptions, client, networkCode) {
  const {
    createPsbtAsync,
    decodeRawTransactionAsync,
    decodepsbtAsync
  } = initializePromisifiedMethods(client);

  try {
    const { rawtx, inputs } = buildPsbtOptions || {};
    if (!rawtx || typeof rawtx !== 'string') throw new Error('Missing rawtx');
    if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('Missing inputs');

    // 1) Decode the raw TX to gather its outputs (e.g. [ { address: X, amount: Y }, { data: "hex" }, ... ])
    const decoded = await decodeRawTransactionAsync(rawtx);
    if (!decoded || !Array.isArray(decoded.vout)) {
      throw new Error('Failed to decode raw transaction');
    }

    // We convert each output into the format needed by createpsbt:
    // { [address]: amount } or { data: <hex payload> } for OP_RETURN
    const outputsForRpc = [];
    for (const out of decoded.vout) {
      const value = out.value; // LTC
      const spk = out.scriptPubKey || {};

      if (spk.type === 'nulldata') {
        const parts = spk.asm ? spk.asm.split(' ') : [];
        const opReturnHex = parts[1] || '';
        outputsForRpc.push({ data: opReturnHex });
      } else {
        const address = spk.address || (Array.isArray(spk.addresses) && spk.addresses[0]);
        if (!address) {
          throw new Error(`Output script is not recognized as an address: ${spk.asm}`);
        }
        outputsForRpc.push({ [address]: value });
      }
    }

    // 2) Build the 'inputs' param for createpsbt
    const inputsForRpc = inputs.map((inp) => ({
      txid: inp.txid,
      vout: inp.vout,
      amount: inp.amount,
    }));

    const result = await createPsbtAsync(inputsForRpc, outputsForRpc);
    await decodepsbtAsync(result);

    // 4) Convert the base64 PSBT => bitcoinjs-lib PSBT object
    const network = getNetworkConfig(networkCode);
    const psbt = Psbt.fromBase64(result, { network });

    // 5) Inject validated witnessUtxo value (satoshis) and optional witnessScript
    inputs.forEach((inp, i) => {
      const amtBn = new BigNumber(inp.amount);
      if (!amtBn.isFinite() || amtBn.isNegative()) {
        throw new RangeError(`Invalid input ${i} amount: ${inp.amount}`);
      }
      const valueSats = amtBn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).toNumber();
      if (!Number.isSafeInteger(valueSats) || valueSats < 0) {
        throw new RangeError(`Input ${i} satoshi amount out of safe range`);
      }
      if (typeof inp.scriptPubKey !== 'string' || !/^[0-9a-fA-F]+$/.test(inp.scriptPubKey) || inp.scriptPubKey.length % 2 !== 0) {
        throw new Error(`Invalid scriptPubKey hex on input ${i}`);
      }
      const script = Buffer.from(inp.scriptPubKey, 'hex');

      psbt.updateInput(i, {
        witnessUtxo: {
          script,
          value: valueSats,
        },
      });

      if (inp.redeemScript) {
        if (typeof inp.redeemScript !== 'string' || !/^[0-9a-fA-F]+$/.test(inp.redeemScript) || inp.redeemScript.length % 2 !== 0) {
          throw new Error(`Invalid redeemScript hex on input ${i}`);
        }
        psbt.updateInput(i, {
          witnessScript: Buffer.from(inp.redeemScript, 'hex'),
        });
      }
    });

    // 6) Export the final PSBT as hex
    const psbtHex = psbt.toHex();
    return { data: psbtHex };

  } catch (err) {
    console.error('buildPsbtViaRpc error:', err.message);
    return { error: err.message };
  }
}


/*
const buildPsbt = (buildPsbtOptions, networkCode) => {
    try {
        const { rawtx, inputs } = buildPsbtOptions;
        const tx = Transaction.fromHex(rawtx);
             const network = getNetworkConfig(networkCode);
             console.log('network code '+networkCode+JSON.stringify(network))
        const psbt = new Psbt({ network: network });

        inputs.forEach((input) => {
            const hash = input.txid;
            const index = input.vout;
            const value = BigInt(input.amount * 100000000);
            const script = Uint8Array.from(Buffer.from(input.scriptPubKey, 'hex'));
            const witnessUtxo = { script, value };
            const inputObj = { hash, index, witnessUtxo };

            if (input.redeemScript) {
                inputObj.witnessScript = Uint8Array.from(Buffer.from(input.redeemScript, 'hex'));
            }

            psbt.addInput(inputObj);
        });

        tx.outs.forEach((output) => {
            psbt.addOutput(output);
        });

        const psbtHex = psbt.toHex();
        return { data: psbtHex };
    } catch (error) {
        console.error('Error building PSBT:', error.message);
        return { error: error.message };
    }
};*/

const getEnoughInputs2 = (_inputs, amount) => {
    if (!Array.isArray(_inputs)) {
        throw new TypeError('Inputs must be an array');
    }
    const targetBn = new BigNumber(amount);
    if (!targetBn.isFinite() || targetBn.isNegative()) {
        throw new RangeError(`Invalid target amount: ${amount}`);
    }
    const feePerInputBn = new BigNumber(0.2).times(minFeeLtcPerKb);
    const finalInputs = [];
    let sumBn = new BigNumber(0);

    for (const u of _inputs) {
        if (!u || typeof u !== 'object') continue;
        const uAmtBn = new BigNumber(u.amount);
        if (!uAmtBn.isFinite() || uAmtBn.lte(0)) continue;

        const requiredWithNextFee = targetBn.plus(feePerInputBn.times(finalInputs.length + 1));
        if (sumBn.lt(requiredWithNextFee)) {
            finalInputs.push(u);
            sumBn = sumBn.plus(uAmtBn);
        }
        const currentFee = feePerInputBn.times(finalInputs.length);
        if (finalInputs.length > 0 && sumBn.gte(targetBn.plus(currentFee))) {
            break;
        }
    }

    const feeBn = feePerInputBn.times(finalInputs.length);
    if (finalInputs.length === 0 || sumBn.lt(targetBn.plus(feeBn))) {
        throw new Error('Insufficient UTXO funds to cover target amount and fee');
    }
    return { finalInputs, fee: feeBn.toNumber(), amountSum: sumBn.toNumber() };
};


const getEnoughInputs = (_inputs, amount) => {
    if (!Array.isArray(_inputs)) {
        throw new TypeError('Inputs must be an array');
    }
    const targetBn = new BigNumber(amount);
    if (!targetBn.isFinite() || targetBn.isNegative()) {
        throw new RangeError(`Invalid target amount: ${amount}`);
    }
    const finalInputs = [];
    let sumBn = new BigNumber(0);

    for (const u of _inputs) {
        if (!u || typeof u !== 'object') continue;
        const uAmtBn = new BigNumber(u.amount);
        if (!uAmtBn.isFinite() || uAmtBn.lte(0)) continue;

        if (sumBn.lt(targetBn)) {
            finalInputs.push(u);
            sumBn = sumBn.plus(uAmtBn);
        }
        if (sumBn.gte(targetBn)) break;
    }

    if (finalInputs.length === 0 || sumBn.lt(targetBn)) {
        throw new Error('Insufficient UTXO funds to cover target amount');
    }
    const fee = new BigNumber(0.2).times(minFeeLtcPerKb).times(finalInputs.length).toNumber();
    return { finalInputs, fee };
};

/*
const signPsbtRawTx = (signOptions, client) => {
    try {
        const {wif, network, psbtHex } = signOptions;
        const {signpsbtAsync} = initializePromisifiedMethods(client)
        const psbt = Psbt.fromHex(psbtHex); 
        //const psbt64 = Psbt.toBase64(psbt)
        //const signResult = signpsbtAsync(psbt64)
        console.log('sign psbt params '+JSON.stringify(signOptions))
             const networkObj = getNetworkConfig(network);
        const keypair = ECPair.fromWIF(wif, networkObj); // Derive keypair from WIF (Wallet Import Format)
        console.log('network '+JSON.stringify(networkObj))// Create a Psbt instance from the provided hex
        console.log('Signing inputs with keypair:', keypair.publicKey.toString('hex'));
        psbt.data.inputs.forEach((input, i) => {
            console.log(`Input ${i}:`, input);
        });
        console.log('components inside sign Psbt Raw '+JSON.stringify(keypair)+' '+psbt+' '+psbtHex)
        // Sign all inputs using the provided keyPair
        psbt.signAllInputs(keypair);

        const newPsbtHex = psbt.toHex(); // Get the hex of the PSBT after signing

        console.log('output '+newPsbtHex)
        try {
            psbt.finalizeAllInputs(); // Finalize the inputs of the PSBT (lock them for signing)
            //psbt.validate();
            
            const finalHex = psbt.extractTransaction().toHex(); // Extract the final transaction in hex
            console.log('final hex '+finalHex)
            return { data: { psbtHex: newPsbtHex, isFinished: true, hex: finalHex } };
        } catch (err) {
            console.log('cant finalize a partially signed psbt')
            return { data: { psbtHex: newPsbtHex, isFinished: false } }; // Return hex if finalizing fails
        }
    } catch (error) {

        return { error: error.message }; // Catch any errors and return the error message
    }
};*/

    const signPsbtRawTx = async (signOptions, client) => {
        try {
            const { psbtHex } = signOptions || {};
            if (typeof psbtHex !== 'string' || !/^[0-9a-fA-F]+$/.test(psbtHex) || psbtHex.length % 2 !== 0) {
                throw new Error('Invalid psbtHex provided for signing');
            }
            const { signpsbtAsync } = initializePromisifiedMethods(client);

            // Convert PSBT to Base64 for walletprocesspsbt RPC (keeps private keys inside node wallet)
            const psbt = Psbt.fromHex(psbtHex);
            const psbt64 = psbt.toBase64();

            // Use RPC to sign the PSBT
            const signResult = await signpsbtAsync(psbt64);

            // Check if the RPC returned a valid result
            if (!signResult || !signResult.psbt) {
                throw new Error('RPC signing failed or returned invalid result');
            }

            // Convert the returned PSBT back to a Psbt object
            const signedPsbt = Psbt.fromBase64(signResult.psbt);
            const signedHex = signedPsbt.toHex();

            if (signResult.complete) {
                const finalHex = signedPsbt.extractTransaction().toHex();
                return { data: { psbtHex: signedHex, isFinished: true, hex: finalHex } };
            } else {
                return { data: { psbtHex: signedHex, isFinished: false } };
            }
        } catch (error) {
            console.error('Error during RPC PSBT signing:', error.message);
            return { error: error.message };
        }
    };


// Function to build and sign Token Trade transaction
const buildTokenTradeTransaction = async (trade, buyerKeyPair, sellerKeyPair, commitUTXOs, payload, client) => {
    try {
        const { signrawtransactionwithwalletAsync } = initializePromisifiedMethods(client);

        const transaction = new litecore.Transaction();

        // Add inputs (UTXOs)
        commitUTXOs.forEach(utxo => {
            transaction.from({
                txId: utxo.txid,
                outputIndex: utxo.vout,
                script: utxo.scriptPubKey,
                satoshis: new BigNumber(utxo.amount).times(1e8).integerValue().toNumber()
            });
        });

        // Add outputs (token trade via OP_RETURN)
        transaction.addData(payload);

        // Serialize transaction to raw hex
        const rawTxHex = transaction.serialize();

        // Sign the transaction using the Litecoin wallet
        const signResult = await signrawtransactionwithwalletAsync(rawTxHex);
        if (!signResult || !signResult.hex) {
            throw new Error('Signing transaction failed');
        }

        return signResult.hex;
    } catch (error) {
        throw new Error(`Token Trade Transaction Build Error: ${error.message}`);
    }
};

// Function to build and sign Futures Transaction
const buildFuturesTransaction = async (trade, buyerKeyPair, sellerKeyPair, commitUTXOs, payload, client) => {
    try {
        const { signrawtransactionwithwalletAsync } = initializePromisifiedMethods(client);

        const transaction = new litecore.Transaction();

        // Add inputs (UTXOs)
        commitUTXOs.forEach(utxo => {
            transaction.from({
                txId: utxo.txid,
                outputIndex: utxo.vout,
                script: utxo.scriptPubKey,
                satoshis: new BigNumber(utxo.amount).times(1e8).integerValue().toNumber()
            });
        });

        // Add outputs (futures trade via OP_RETURN)
        transaction.addData(payload);

        // Serialize transaction to raw hex
        const rawTxHex = transaction.serialize();

        // Sign the transaction using the Litecoin wallet
        const signResult = await signrawtransactionwithwalletAsync(rawTxHex);
        if (!signResult || !signResult.hex) {
            throw new Error('Signing transaction failed');
        }

        return signResult.hex;
    } catch (error) {
        throw new Error(`Futures Transaction Build Error: ${error.message}`);
    }
};

const getUTXOFromCommit = async (rawtx, multySigChannelData, client, network) => {
    try {
        // Initialize promisified methods for the client
        const { decoderawtransactionAsync } = initializePromisifiedMethods(client);

        // Decode the raw transaction
        const decodedTx = await decoderawtransactionAsync(rawtx);
        if (!decodedTx || !decodedTx.vout) {
            throw new Error('Failed to decode raw transaction');
        }

        // Find the UTXO matching the multisig channel address
        const vout = decodedTx.vout.find(output => 
            output.scriptPubKey?.addresses?.includes(multySigChannelData?.address)
        );
        if (!vout) {
            throw new Error('UTXO for multisig address not found');
        }

        // Return the UTXO details
        return {
            amount: vout.value,
            vout: vout.n,
            txid: decodedTx.txid,
            scriptPubKey: multySigChannelData.scriptPubKey,
            redeemScript: multySigChannelData.redeemScript,
            network, // Pass the network for consistency
        };
    } catch (error) {
        throw new Error(`getUTXOFromCommit Error: ${error.message}`);
    }
};

module.exports = {
    buildLitecoinTransaction,
    buildTokenTradeTransaction,
    buildFuturesTransaction,
    getUTXOFromCommit,
    signPsbtRawTx,
    getEnoughInputs,
    getEnoughInputs2,
    formatAmount,
    getNetworkConfig,
};
