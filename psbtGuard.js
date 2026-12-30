'use strict';

const crypto = require('crypto');

const PSBT_MAGIC = Buffer.from([0x70, 0x73, 0x62, 0x74, 0xff]);
const MAX_PSBT_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_FEE_SATS = 1_000_000n; // 0.01 LTC/BTC safety ceiling

function isEvenHex(str) {
  return typeof str === 'string' && str.length > 0 && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str);
}

function readCompactSize(buf, offset) {
  if (offset >= buf.length) {
    throw new Error('Unexpected EOF reading CompactSize');
  }
  const first = buf[offset];
  if (first < 0xfd) {
    return { value: first, nextOffset: offset + 1 };
  }
  if (first === 0xfd) {
    if (offset + 3 > buf.length) throw new Error('Truncated CompactSize (uint16)');
    const value = buf.readUInt16LE(offset + 1);
    if (value < 0xfd) throw new Error('Non-canonical CompactSize (uint16)');
    return { value, nextOffset: offset + 3 };
  }
  if (first === 0xfe) {
    if (offset + 5 > buf.length) throw new Error('Truncated CompactSize (uint32)');
    const value = buf.readUInt32LE(offset + 1);
    if (value <= 0xffff) throw new Error('Non-canonical CompactSize (uint32)');
    return { value, nextOffset: offset + 5 };
  }
  if (offset + 9 > buf.length) throw new Error('Truncated CompactSize (uint64)');
  const big = buf.readBigUInt64LE(offset + 1);
  if (big <= 0xffffffffn) throw new Error('Non-canonical CompactSize (uint64)');
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CompactSize exceeds safe integer');
  return { value: Number(big), nextOffset: offset + 9 };
}

function readMap(buf, offset) {
  const entries = new Map();
  let pos = offset;
  while (true) {
    if (pos >= buf.length) throw new Error('Unterminated PSBT map');
    const keyLenRes = readCompactSize(buf, pos);
    pos = keyLenRes.nextOffset;
    if (keyLenRes.value === 0) {
      return { entries, nextOffset: pos };
    }
    if (pos + keyLenRes.value > buf.length) throw new Error('Truncated PSBT key');
    const keyHex = buf.subarray(pos, pos + keyLenRes.value).toString('hex');
    pos += keyLenRes.value;

    const valLenRes = readCompactSize(buf, pos);
    pos = valLenRes.nextOffset;
    if (pos + valLenRes.value > buf.length) throw new Error('Truncated PSBT value');
    const value = buf.subarray(pos, pos + valLenRes.value);
    pos += valLenRes.value;

    if (entries.has(keyHex)) {
      throw new Error(`Duplicate PSBT key: ${keyHex}`);
    }
    entries.set(keyHex, value);
  }
}

/**
 * Parse an unsigned non-witness Bitcoin/Litecoin transaction (BIP-174 global unsigned tx).
 */
function parseUnsignedTransaction(txBuf) {
  if (!Buffer.isBuffer(txBuf) || txBuf.length < 10) {
    throw new Error('Invalid unsigned transaction buffer');
  }
  let pos = 0;
  const version = txBuf.readInt32LE(pos);
  pos += 4;

  const vinCountRes = readCompactSize(txBuf, pos);
  pos = vinCountRes.nextOffset;
  if (vinCountRes.value === 0) {
    throw new Error('Unsigned PSBT transaction must not have witness marker or zero inputs');
  }

  const inputs = [];
  for (let i = 0; i < vinCountRes.value; i++) {
    if (pos + 36 > txBuf.length) throw new Error('Truncated transaction input');
    const hashBytes = Buffer.from(txBuf.subarray(pos, pos + 32));
    hashBytes.reverse();
    const txid = hashBytes.toString('hex');
    pos += 32;
    const vout = txBuf.readUInt32LE(pos);
    pos += 4;

    const scriptLenRes = readCompactSize(txBuf, pos);
    pos = scriptLenRes.nextOffset;
    if (scriptLenRes.value !== 0) {
      throw new Error('BIP-174 global unsigned tx inputs must have empty scriptSig');
    }
    if (pos + 4 > txBuf.length) throw new Error('Truncated input sequence');
    const sequence = txBuf.readUInt32LE(pos);
    pos += 4;
    inputs.push({ txid, vout, sequence });
  }

  const voutCountRes = readCompactSize(txBuf, pos);
  pos = voutCountRes.nextOffset;
  const outputs = [];
  for (let i = 0; i < voutCountRes.value; i++) {
    if (pos + 8 > txBuf.length) throw new Error('Truncated transaction output value');
    const valueSats = txBuf.readBigInt64LE(pos);
    if (valueSats < 0n) throw new Error('Negative transaction output value');
    pos += 8;

    const scriptLenRes = readCompactSize(txBuf, pos);
    pos = scriptLenRes.nextOffset;
    if (pos + scriptLenRes.value > txBuf.length) throw new Error('Truncated output scriptPubKey');
    const scriptPubKey = txBuf.subarray(pos, pos + scriptLenRes.value);
    pos += scriptLenRes.value;
    outputs.push({ valueSats, scriptPubKey, scriptPubKeyHex: scriptPubKey.toString('hex') });
  }

  if (pos + 4 !== txBuf.length) {
    throw new Error('Trailing or truncated locktime bytes in unsigned transaction');
  }
  const locktime = txBuf.readUInt32LE(pos);
  return { version, inputs, outputs, locktime };
}

/**
 * Parse a BIP-174 PSBT from hex string without external dependencies.
 */
function parsePsbtHex(psbtHex) {
  if (!isEvenHex(psbtHex)) {
    throw new Error('PSBT must be a non-empty even-length hex string');
  }
  if (psbtHex.length / 2 > MAX_PSBT_BYTES) {
    throw new Error('PSBT exceeds maximum allowed size');
  }
  const buf = Buffer.from(psbtHex, 'hex');
  if (buf.length < PSBT_MAGIC.length || !buf.subarray(0, PSBT_MAGIC.length).equals(PSBT_MAGIC)) {
    throw new Error('Invalid PSBT magic header');
  }

  const globalMap = readMap(buf, PSBT_MAGIC.length);
  const unsignedTxBuf = globalMap.entries.get('00');
  if (!unsignedTxBuf) {
    throw new Error('PSBT missing global unsigned transaction (key 0x00)');
  }
  const tx = parseUnsignedTransaction(unsignedTxBuf);

  let pos = globalMap.nextOffset;
  const inputMaps = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const mapRes = readMap(buf, pos);
    pos = mapRes.nextOffset;
    let witnessUtxo = null;
    const rawWitnessUtxo = mapRes.entries.get('01');
    if (rawWitnessUtxo) {
      if (rawWitnessUtxo.length < 9) throw new Error(`Truncated witnessUtxo on input ${i}`);
      const valueSats = rawWitnessUtxo.readBigInt64LE(0);
      if (valueSats < 0n) throw new Error(`Negative witnessUtxo value on input ${i}`);
      const sLen = readCompactSize(rawWitnessUtxo, 8);
      if (sLen.nextOffset + sLen.value !== rawWitnessUtxo.length) {
        throw new Error(`Malformed witnessUtxo script on input ${i}`);
      }
      const script = rawWitnessUtxo.subarray(sLen.nextOffset);
      witnessUtxo = { valueSats, script, scriptHex: script.toString('hex') };
    }
    const nonWitnessUtxo = mapRes.entries.get('00') || null;
    inputMaps.push({ entries: mapRes.entries, witnessUtxo, nonWitnessUtxo });
  }

  const outputMaps = [];
  for (let i = 0; i < tx.outputs.length; i++) {
    const mapRes = readMap(buf, pos);
    pos = mapRes.nextOffset;
    outputMaps.push({ entries: mapRes.entries });
  }

  if (pos !== buf.length) {
    throw new Error('Trailing bytes after PSBT output maps');
  }

  return {
    unsignedTxHex: unsignedTxBuf.toString('hex'),
    tx,
    inputMaps,
    outputMaps,
  };
}

/**
 * Extract the canonical unsigned transaction hex from a PSBT.
 */
function extractUnsignedTxHex(psbtHex) {
  return parsePsbtHex(psbtHex).unsignedTxHex;
}

/**
 * Verify a counterparty-returned PSBT has the exact same unsigned transaction
 * (inputs, outputs, amounts, scripts, OP_RETURN, locktime) that the buyer built.
 */
function verifyBuyerPsbtUnchanged(expectedUnsignedTxHex, incomingPsbtHex) {
  if (!isEvenHex(expectedUnsignedTxHex)) {
    throw new Error('Missing expected unsigned transaction for buyer PSBT verification');
  }
  const parsed = parsePsbtHex(incomingPsbtHex);
  const expectedBuf = Buffer.from(expectedUnsignedTxHex, 'hex');
  const actualBuf = Buffer.from(parsed.unsignedTxHex, 'hex');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error('Counterparty modified unsigned transaction in PSBT; refusing to sign');
  }
  return parsed;
}

function extractOpReturnPayloadHex(scriptPubKey) {
  if (!Buffer.isBuffer(scriptPubKey) || scriptPubKey.length < 2 || scriptPubKey[0] !== 0x6a) {
    return null;
  }
  const op = scriptPubKey[1];
  let dataOffset = 2;
  let dataLen = 0;
  if (op <= 0x4b) {
    dataLen = op;
  } else if (op === 0x4c) {
    if (scriptPubKey.length < 3) return null;
    dataLen = scriptPubKey[2];
    dataOffset = 3;
  } else if (op === 0x4d) {
    if (scriptPubKey.length < 4) return null;
    dataLen = scriptPubKey.readUInt16LE(2);
    dataOffset = 4;
  } else {
    return null;
  }
  if (dataOffset + dataLen > scriptPubKey.length) return null;
  return scriptPubKey.subarray(dataOffset, dataOffset + dataLen).toString('hex');
}

function extractOutputFromRawTx(rawTxBuf, voutIndex) {
  // Parse standard or segwit raw transaction to recover nonWitnessUtxo output
  let pos = 4;
  if (rawTxBuf.length < 10) throw new Error('Invalid nonWitnessUtxo raw transaction');
  let hasWitness = false;
  if (rawTxBuf[pos] === 0x00 && rawTxBuf[pos + 1] === 0x01) {
    hasWitness = true;
    pos += 2;
  }
  const vinCount = readCompactSize(rawTxBuf, pos);
  pos = vinCount.nextOffset;
  for (let i = 0; i < vinCount.value; i++) {
    pos += 36;
    const sLen = readCompactSize(rawTxBuf, pos);
    pos = sLen.nextOffset + sLen.value + 4;
    if (pos > rawTxBuf.length) throw new Error('Truncated nonWitnessUtxo input');
  }
  const voutCount = readCompactSize(rawTxBuf, pos);
  pos = voutCount.nextOffset;
  if (voutIndex >= voutCount.value) {
    throw new Error(`nonWitnessUtxo missing vout ${voutIndex}`);
  }
  let target = null;
  for (let i = 0; i < voutCount.value; i++) {
    if (pos + 8 > rawTxBuf.length) throw new Error('Truncated nonWitnessUtxo output');
    const valueSats = rawTxBuf.readBigInt64LE(pos);
    if (valueSats < 0n) throw new Error('Negative nonWitnessUtxo output value');
    pos += 8;
    const sLen = readCompactSize(rawTxBuf, pos);
    pos = sLen.nextOffset;
    if (pos + sLen.value > rawTxBuf.length) throw new Error('Truncated nonWitnessUtxo script');
    const script = rawTxBuf.subarray(pos, pos + sLen.value);
    pos += sLen.value;
    if (i === voutIndex) {
      target = { valueSats, script, scriptHex: script.toString('hex') };
    }
  }
  if (!target || (hasWitness && pos > rawTxBuf.length)) {
    throw new Error('Failed to parse nonWitnessUtxo target output');
  }
  return target;
}

/**
 * Verify an untrusted PSBT proposed by the buyer before the seller signs it.
 * Prevents blind-signing wallet UTXO drainage, miner-fee burning, missing channel input,
 * missing TradeLayer OP_RETURN payload, and underpaid LTC outputs.
 */
function verifySellerPsbt({
  psbtHex,
  expectedCommitUtxo,
  forbiddenOutpoints = [],
  forbiddenScripts = [],
  expectedOpReturnPrefixHex = '746c', // ASCII "tl"
  minSellerPayoutSats = 0n,
  sellerScriptPubKeyHex = null,
  maxFeeSats = DEFAULT_MAX_FEE_SATS,
}) {
  if (!expectedCommitUtxo || !isEvenHex(expectedCommitUtxo.txid) || expectedCommitUtxo.txid.length !== 64 || !Number.isInteger(expectedCommitUtxo.vout) || expectedCommitUtxo.vout < 0) {
    throw new Error('Missing or invalid expectedCommitUtxo for seller PSBT verification');
  }

  const parsed = parsePsbtHex(psbtHex);
  const expectedTxid = expectedCommitUtxo.txid.toLowerCase();
  const expectedVout = expectedCommitUtxo.vout;
  const expectedScriptHex = expectedCommitUtxo.scriptPubKey ? expectedCommitUtxo.scriptPubKey.toLowerCase() : null;

  const forbiddenOutpointSet = new Set(
    forbiddenOutpoints.map((o) => `${String(o.txid).toLowerCase()}:${Number(o.vout)}`)
  );
  const forbiddenScriptSet = new Set(
    forbiddenScripts.filter(Boolean).map((s) => String(s).toLowerCase())
  );

  let foundCommitCount = 0;
  let totalInSats = 0n;

  for (let i = 0; i < parsed.tx.inputs.length; i++) {
    const inp = parsed.tx.inputs[i];
    const map = parsed.inputMaps[i];
    const key = `${inp.txid.toLowerCase()}:${inp.vout}`;
    const isExpectedCommit = inp.txid.toLowerCase() === expectedTxid && inp.vout === expectedVout;

    // Resolve input UTXO value & scriptPubKey
    let utxoInfo = map.witnessUtxo;
    if (!utxoInfo && map.nonWitnessUtxo) {
      utxoInfo = extractOutputFromRawTx(map.nonWitnessUtxo, inp.vout);
    }
    if (!utxoInfo) {
      throw new Error(`PSBT input ${i} missing witnessUtxo/nonWitnessUtxo metadata; refusing to blind-sign`);
    }

    totalInSats += utxoInfo.valueSats;

    if (isExpectedCommit) {
      foundCommitCount += 1;
      if (expectedScriptHex && utxoInfo.scriptHex.toLowerCase() !== expectedScriptHex) {
        throw new Error('Commit input scriptPubKey does not match expected multisig channel');
      }
    } else {
      if (forbiddenOutpointSet.has(key)) {
        throw new Error(`Unauthorized seller wallet UTXO ${key} present in PSBT input ${i}`);
      }
      if (forbiddenScriptSet.has(utxoInfo.scriptHex.toLowerCase())) {
        throw new Error(`Unauthorized input ${i} spending seller wallet scriptPubKey`);
      }
    }
  }

  if (foundCommitCount !== 1) {
    throw new Error(`Expected exactly 1 commit channel input (${expectedTxid}:${expectedVout}), found ${foundCommitCount}`);
  }

  let totalOutSats = 0n;
  let hasExpectedOpReturn = false;
  let sellerPayoutSats = 0n;
  const normSellerScript = sellerScriptPubKeyHex ? sellerScriptPubKeyHex.toLowerCase() : null;
  const normPrefix = expectedOpReturnPrefixHex ? expectedOpReturnPrefixHex.toLowerCase() : '';

  for (const out of parsed.tx.outputs) {
    totalOutSats += out.valueSats;
    const opPayload = extractOpReturnPayloadHex(out.scriptPubKey);
    if (opPayload !== null) {
      if (!normPrefix || opPayload.toLowerCase().startsWith(normPrefix)) {
        hasExpectedOpReturn = true;
      }
    }
    if (normSellerScript && out.scriptPubKeyHex.toLowerCase() === normSellerScript) {
      sellerPayoutSats += out.valueSats;
    }
  }

  if (totalOutSats > totalInSats) {
    throw new Error('PSBT output value exceeds input value');
  }
  const feeSats = totalInSats - totalOutSats;
  const maxFeeBig = typeof maxFeeSats === 'bigint' ? maxFeeSats : BigInt(Math.floor(Number(maxFeeSats)));
  if (feeSats > maxFeeBig) {
    throw new Error(`PSBT fee (${feeSats} sats) exceeds maximum allowed (${maxFeeBig} sats)`);
  }

  if (normPrefix && !hasExpectedOpReturn) {
    throw new Error('PSBT missing expected TradeLayer OP_RETURN payload');
  }

  const minPayoutBig = typeof minSellerPayoutSats === 'bigint' ? minSellerPayoutSats : BigInt(Math.floor(Number(minSellerPayoutSats)));
  if (minPayoutBig > 0n) {
    if (!normSellerScript) {
      throw new Error('sellerScriptPubKeyHex required when verifying seller payout');
    }
    if (sellerPayoutSats < minPayoutBig) {
      throw new Error(`PSBT seller payout (${sellerPayoutSats} sats) is below expected (${minPayoutBig} sats)`);
    }
  }

  return { parsed, feeSats, totalInSats, totalOutSats, sellerPayoutSats };
}

module.exports = {
  isEvenHex,
  parsePsbtHex,
  extractUnsignedTxHex,
  verifyBuyerPsbtUnchanged,
  verifySellerPsbt,
  DEFAULT_MAX_FEE_SATS,
};
