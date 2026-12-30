'use strict';

const { Psbt, payments } = require('bitcoinjs-lib');
const { ECPairFactory } = require('ecpair');
const ecc = require('tiny-secp256k1');
const ECPair = ECPairFactory(ecc);
const { Buffer } = require('buffer');

const HEX_RE = /^[0-9a-fA-F]+$/;

// Helper function to verify secp256k1 signatures against a 32-byte sighash
const verifySignature = (pubkeyHex, sigHex, messageHash) => {
    if (
        typeof pubkeyHex !== 'string' || !HEX_RE.test(pubkeyHex) || pubkeyHex.length % 2 !== 0 ||
        typeof sigHex !== 'string' || !HEX_RE.test(sigHex) || sigHex.length % 2 !== 0
    ) {
        return false;
    }
    const msgBuf = Buffer.isBuffer(messageHash)
        ? messageHash
        : (messageHash instanceof Uint8Array ? Buffer.from(messageHash) : null);
    if (!msgBuf || msgBuf.length !== 32) {
        return false;
    }

    try {
        const pubkey = Buffer.from(pubkeyHex, 'hex');
        const signature = Buffer.from(sigHex, 'hex');
        const keyPair = ECPair.fromPublicKey(pubkey);
        return keyPair.verify(msgBuf, signature) === true;
    } catch (e) {
        console.error('Signature verification failed', e?.message || e);
        return false;
    }
};

function classifyScript(scriptBuf) {
    try {
        payments.p2wpkh({ output: scriptBuf });
        return 'P2WPKH';
    } catch {}
    try {
        payments.p2pkh({ output: scriptBuf });
        return 'P2PKH';
    } catch {}
    try {
        payments.p2wsh({ output: scriptBuf });
        return 'P2WSH';
    } catch {}
    if (scriptBuf.length > 0 && scriptBuf[0] === 0x6a) {
        return 'OP_RETURN';
    }
    return 'UNKNOWN';
}

function validator(pubkey, msghash, signature) {
    return ECPair.fromPublicKey(pubkey).verify(msghash, signature);
}

function analyzePsbt(psbtHex) {
    if (typeof psbtHex !== 'string' || !HEX_RE.test(psbtHex) || psbtHex.length % 2 !== 0) {
        throw new Error('Invalid PSBT hex');
    }
    const psbt = Psbt.fromHex(psbtHex);

    const inputs = psbt.data.inputs.map((input, index) => {
        const signaturesValid = Array.isArray(input.partialSig) && input.partialSig.length > 0
            ? psbt.validateSignaturesOfInput(index, validator)
            : false;
        const scriptType = input.witnessUtxo?.script ? classifyScript(input.witnessUtxo.script) : 'UNKNOWN';
        return {
            index,
            witnessScript: input.witnessScript ? input.witnessScript.toString('hex') : null,
            partialSigCount: Array.isArray(input.partialSig) ? input.partialSig.length : 0,
            signaturesValid,
            scriptType,
        };
    });

    const outputs = psbt.txOutputs.map((output, index) => ({
        index,
        value: output.value,
        scriptHex: output.script.toString('hex'),
        scriptType: classifyScript(output.script),
    }));

    return { inputs, outputs };
}

module.exports = { verifySignature, analyzePsbt, classifyScript };

if (require.main === module) {
    const psbtHex = process.argv[2] || '';
    if (!psbtHex) {
        console.error('Usage: node analyzepsbt.js <psbtHex>');
        process.exit(1);
    }
    console.log(JSON.stringify(analyzePsbt(psbtHex), null, 2));
}
