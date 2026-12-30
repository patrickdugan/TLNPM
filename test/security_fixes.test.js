'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');

/**
 * Helper to require project modules with minimal deterministic mocks for
 * external/optional packages not installed in offline test runs.
 */
function withStubbedRequires(stubs, fn) {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return fn();
  } finally {
    Module._load = origLoad;
  }
}

/**
 * Minimal BigNumber shim matching bignumber.js v9 API used by txEncoder/litecoreTxBuilder/seller/orderbook,
 * used only when bignumber.js is not installed in node_modules.
 */
function loadBigNumberOrShim() {
  try {
    return require('bignumber.js');
  } catch {
    const SCALE = 100_000_000_000_000_000_000n; // 1e20 fixed scale
    class BigNumberShim {
      constructor(v) {
        if (v instanceof BigNumberShim) {
          this._nan = v._nan;
          this._inf = v._inf;
          this._neg = v._neg;
          this._num = v._num;
          this._raw = v._raw;
          return;
        }
        if (typeof v === 'boolean' || v === null || v === undefined) {
          this._nan = true; this._inf = false; this._neg = false; this._num = NaN; this._raw = 'NaN';
          return;
        }
        const n = Number(v);
        this._num = n;
        this._nan = Number.isNaN(n);
        this._inf = !Number.isFinite(n) && !this._nan;
        this._neg = !this._nan && (n < 0 || String(v).trim().startsWith('-'));
        this._raw = typeof v === 'string' ? v.trim() : String(v);
      }
      isFinite() { return !this._nan && !this._inf; }
      isNaN() { return this._nan; }
      isNegative() { return !this._nan && this._num < 0; }
      isInteger() { return this.isFinite() && Number.isInteger(this._num); }
      gt(other) { return this._num > new BigNumberShim(other)._num; }
      gte(other) { return this._num >= new BigNumberShim(other)._num; }
      lt(other) { return this._num < new BigNumberShim(other)._num; }
      lte(other) { return this._num <= new BigNumberShim(other)._num; }
      comparedTo(other) {
        const o = new BigNumberShim(other)._num;
        return this._num < o ? -1 : (this._num > o ? 1 : 0);
      }
      plus(other) {
        const o = new BigNumberShim(other);
        const a = Math.round(this._num * 1e12);
        const b = Math.round(o._num * 1e12);
        return new BigNumberShim((a + b) / 1e12);
      }
      minus(other) {
        const o = new BigNumberShim(other);
        const a = Math.round(this._num * 1e12);
        const b = Math.round(o._num * 1e12);
        return new BigNumberShim((a - b) / 1e12);
      }
      times(other) {
        const o = new BigNumberShim(other);
        if (this._nan || o._nan) return new BigNumberShim(NaN);
        // Use exact BigInt string decimal multiply when possible
        if (/^-?\d+(\.\d+)?$/.test(this._raw) && /^-?\d+(\.\d+)?$/.test(o._raw)) {
          const [i1, f1 = ''] = this._raw.replace('-', '').split('.');
          const [i2, f2 = ''] = o._raw.replace('-', '').split('.');
          const prod = BigInt(i1 + f1) * BigInt(i2 + f2);
          const dec = f1.length + f2.length;
          const sign = (this._neg !== o._neg && prod !== 0n) ? '-' : '';
          if (dec === 0) return new BigNumberShim(sign + prod.toString());
          const s = prod.toString().padStart(dec + 1, '0');
          const intPart = s.slice(0, s.length - dec);
          const fracPart = s.slice(s.length - dec).replace(/0+$/, '');
          return new BigNumberShim(sign + (fracPart ? `${intPart}.${fracPart}` : intPart));
        }
        return new BigNumberShim(this._num * o._num);
      }
      dividedBy(other) {
        return new BigNumberShim(this._num / new BigNumberShim(other)._num);
      }
      integerValue(rm) {
        if (!this.isFinite()) return new BigNumberShim(NaN);
        if (/^-?\d+(\.\d+)?$/.test(this._raw)) {
          const neg = this._raw.startsWith('-');
          const [intPart, fracPart = ''] = this._raw.replace('-', '').split('.');
          let bi = BigInt(intPart);
          if (rm === BigNumberShim.ROUND_FLOOR && neg && /[1-9]/.test(fracPart)) {
            bi += 1n;
          }
          return new BigNumberShim((neg && bi > 0n ? '-' : '') + bi.toString());
        }
        return new BigNumberShim(rm === BigNumberShim.ROUND_FLOOR ? Math.floor(this._num) : Math.round(this._num));
      }
      toFixed(dp) {
        if (dp === 0 && /^-?\d+(\.\d+)?$/.test(this._raw)) {
          return this._raw.split('.')[0];
        }
        return dp === undefined ? String(this._num) : this._num.toFixed(dp);
      }
      toString(base) {
        if (!this.isFinite()) return String(this._num);
        if (base && /^-?\d+$/.test(this._raw)) {
          return BigInt(this._raw).toString(base);
        }
        return base ? this._num.toString(base) : this._raw;
      }
      toNumber() { return this._num; }
    }
    BigNumberShim.ROUND_FLOOR = 3;
    BigNumberShim.maximum = (a, b) => (new BigNumberShim(a).gte(b) ? new BigNumberShim(a) : new BigNumberShim(b));
    return BigNumberShim;
  }
}

const BigNumber = loadBigNumberOrShim();

/**
 * Helper to construct a minimal valid BIP-174 PSBT hex for testing psbtGuard / buyer / seller.
 */
function buildTestPsbtHex({ inputs, outputs }) {
  const writeCompact = (n) => {
    if (n < 0xfd) return Buffer.from([n]);
    if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
  };
  const kv = (keyBytes, valBytes) => Buffer.concat([
    writeCompact(keyBytes.length), keyBytes,
    writeCompact(valBytes.length), valBytes,
  ]);

  // Build unsigned tx
  const txParts = [];
  const ver = Buffer.alloc(4); ver.writeInt32LE(2, 0); txParts.push(ver);
  txParts.push(writeCompact(inputs.length));
  for (const inp of inputs) {
    const h = Buffer.from(inp.txid, 'hex'); h.reverse();
    const vout = Buffer.alloc(4); vout.writeUInt32LE(inp.vout, 0);
    const seq = Buffer.alloc(4); seq.writeUInt32LE(inp.sequence ?? 0xffffffff, 0);
    txParts.push(h, vout, Buffer.from([0x00]), seq);
  }
  txParts.push(writeCompact(outputs.length));
  for (const out of outputs) {
    const val = Buffer.alloc(8); val.writeBigInt64LE(BigInt(out.valueSats), 0);
    const spk = Buffer.from(out.scriptPubKeyHex, 'hex');
    txParts.push(val, writeCompact(spk.length), spk);
  }
  const locktime = Buffer.alloc(4); locktime.writeUInt32LE(0, 0); txParts.push(locktime);
  const unsignedTx = Buffer.concat(txParts);

  const psbtParts = [
    Buffer.from([0x70, 0x73, 0x62, 0x74, 0xff]),
    kv(Buffer.from([0x00]), unsignedTx),
    Buffer.from([0x00]), // end global map
  ];

  for (const inp of inputs) {
    if (inp.witnessUtxo) {
      const val = Buffer.alloc(8); val.writeBigInt64LE(BigInt(inp.witnessUtxo.valueSats), 0);
      const spk = Buffer.from(inp.witnessUtxo.scriptPubKeyHex, 'hex');
      const wutxo = Buffer.concat([val, writeCompact(spk.length), spk]);
      psbtParts.push(kv(Buffer.from([0x01]), wutxo));
    }
    if (inp.partialSig) {
      const key = Buffer.concat([Buffer.from([0x02]), Buffer.from(inp.partialSig.pubkeyHex, 'hex')]);
      psbtParts.push(kv(key, Buffer.from(inp.partialSig.sigHex, 'hex')));
    }
    psbtParts.push(Buffer.from([0x00])); // end input map
  }
  for (let i = 0; i < outputs.length; i++) {
    psbtParts.push(Buffer.from([0x00])); // end output map
  }
  return Buffer.concat(psbtParts).toString('hex');
}

function makeOpReturnScriptHex(asciiPayload) {
  const data = Buffer.from(asciiPayload, 'utf8');
  return Buffer.concat([Buffer.from([0x6a, data.length]), data]).toString('hex');
}

/* ============================================================================
 * TL-01: Hardcoded exchange API credentials removed from keys.js
 * ========================================================================== */
test('TL-01: keys.js has no hardcoded credentials and reads from env', () => {
  const src = fs.readFileSync(path.join(ROOT, 'keys.js'), 'utf8');
  assert.doesNotMatch(src, /0Ufc14PwxI|kHUkRMaldh/);

  const prevKey = process.env.BINANCE_API_KEY;
  const prevSec = process.env.BINANCE_API_SECRET;
  try {
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
    delete require.cache[require.resolve('../keys.js')];
    const empty = require('../keys.js');
    assert.equal(empty.apiKey, '');
    assert.equal(empty.secret, '');

    process.env.BINANCE_API_KEY = 'env-test-key';
    process.env.BINANCE_API_SECRET = 'env-test-secret';
    delete require.cache[require.resolve('../keys.js')];
    const loaded = require('../keys.js');
    assert.equal(loaded.apiKey, 'env-test-key');
    assert.equal(loaded.secret, 'env-test-secret');
  } finally {
    if (prevKey === undefined) delete process.env.BINANCE_API_KEY; else process.env.BINANCE_API_KEY = prevKey;
    if (prevSec === undefined) delete process.env.BINANCE_API_SECRET; else process.env.BINANCE_API_SECRET = prevSec;
  }
});

/* ============================================================================
 * TL-04: ws-transport recursion DoS, listener removal, prototype pollution, URL & size checks
 * ========================================================================== */
test('TL-04: ws-transport off()/removeListener() removes listeners without recursion', () => {
  const { WsTransport } = require('../ws-transport.js');
  const transport = new WsTransport('wss://example.com/ws', {}, 'LTCTEST');

  let count = 0;
  const handler = () => { count += 1; };
  transport.on('custom-ev', handler);
  transport.emit('custom-ev', {});
  assert.equal(count, 1);

  // Previously triggered RangeError infinite recursion and failed to remove listener
  transport.off('custom-ev', handler);
  transport.emit('custom-ev', {});
  assert.equal(count, 1);

  // Also test removeListener and wildcard off(event)
  transport.on('ev2', handler);
  transport.removeListener('ev2', handler);
  transport.emit('ev2', {});
  assert.equal(count, 1);

  transport.once('order:saved', handler);
  transport.off('order:saved');
  transport.emit('order:saved', { id: 1 });
  assert.equal(count, 1);
});

test('TL-04: ws-transport safeParse & swap flattening block prototype pollution and invalid URLs', async () => {
  const { WsTransport, createTransport, validateWsUrl, safeParse, MAX_FRAME_BYTES } = require('../ws-transport.js');

  // Prototype pollution attempt in JSON
  const parsed = safeParse('{"event":"x::swap","__proto__":{"polluted":true},"data":{"constructor":{"prototype":{"polluted2":true}},"ok":1}}');
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).polluted2, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(parsed.data.ok, 1);

  // Oversized frame rejected
  const huge = '{"event":"x","data":"' + 'a'.repeat(MAX_FRAME_BYTES + 10) + '"}';
  assert.equal(safeParse(huge), null);

  // Invalid WebSocket URLs rejected
  assert.throws(() => validateWsUrl('http://evil.com'), /Unsupported WebSocket protocol/);
  assert.throws(() => validateWsUrl('file:///etc/passwd'), /Unsupported WebSocket protocol/);
  assert.throws(() => validateWsUrl('ws://user:pass@127.0.0.1:3001/ws'), /credentials/);
  assert.throws(() => validateWsUrl('ws://127.0.0.1:3001/ws\r\nX-Inject: 1'), /Invalid WebSocket URL/);

  // createTransport preserves network and rejects bad connect URL
  const t = createTransport({ type: 'ws', url: 'wss://ob.example.com:3001/ws' }, {}, 'BTC');
  assert.equal(t.network, 'BTC');
  await assert.rejects(() => t.connect('http://127.0.0.1:3001'), /Unsupported WebSocket protocol/);

  // Test inbound ::swap message handling via mock WebSocket
  class MockWs extends EventEmitter {
    constructor(url) { super(); this.url = url; this.readyState = 1; }
    send(msg) { this.lastSent = msg; }
    close() { this.readyState = 3; }
  }
  MockWs.OPEN = 1;

  const t2 = new WsTransport('wss://ob.example.com/ws', { WebSocket: MockWs }, 'LTCTEST');
  const connectP = t2.connect();
  t2.ws.onopen();
  await connectP;

  let received = null;
  t2.on('peer1::swap', (d) => { received = d; });
  t2.ws.emit('message', JSON.stringify({
    event: 'peer1::swap',
    data: { data: { eventName: 'SELLER:STEP1', socketId: 'peer1', __proto__: { hacked: 1 } } },
  }));
  assert.equal(({}).hacked, undefined);
  assert.equal(received.eventName, 'SELLER:STEP1');
  assert.equal(received.socketId, 'peer1');

  // Outbound emit includes network
  t2.emit('new-order', { amount: 1 });
  assert.equal(JSON.parse(t2.ws.lastSent).network, 'LTCTEST');
});

/* ============================================================================
 * TL-05: client.js & algoAPI.js credential/URL/TLS/path-traversal hardening
 * ========================================================================== */
test('TL-05: client.js rejects hardcoded default creds, non-loopback HTTP, and CRLF injection', () => {
  const stubs = {
    litecoin: { Client: function (cfg) { this.cfg = cfg; } },
    bitcoin: { Client: function (cfg) { this.cfg = cfg; } },
  };
  const saved = {
    RPC_USER: process.env.RPC_USER,
    RPC_PASS: process.env.RPC_PASS,
    LTC_RPC_USER: process.env.LTC_RPC_USER,
    LTC_RPC_PASS: process.env.LTC_RPC_PASS,
    RPC_HOST: process.env.RPC_HOST,
    RPC_ALLOW_REMOTE: process.env.RPC_ALLOW_REMOTE,
  };
  try {
    for (const k of Object.keys(saved)) delete process.env[k];
    delete require.cache[require.resolve('../client.js')];
    const { createLitecoinClient, resolveRpcConfig } = withStubbedRequires(stubs, () => require('../client.js'));

    // Missing credentials must throw (no user/pass fallback)
    assert.throws(() => createLitecoinClient(true), /Missing LTC RPC credentials/);

    // Remote non-loopback rejected by default
    assert.throws(
      () => resolveRpcConfig('LTC', 19332, { host: '10.0.0.5', user: 'u', pass: 'p' }),
      /non-loopback/
    );
    // CRLF rejected
    assert.throws(
      () => resolveRpcConfig('LTC', 19332, { host: '127.0.0.1', user: 'u\r\nX: 1', pass: 'p' }),
      /Invalid or missing RPC user/
    );
    // Invalid port rejected
    assert.throws(
      () => resolveRpcConfig('LTC', 19332, { host: '127.0.0.1', port: 70000, user: 'u', pass: 'p' }),
      /Invalid RPC port/
    );
    // Valid loopback config succeeds
    const client = createLitecoinClient(true, { user: 'rpcu', pass: 'rpcp' });
    assert.equal(client.cfg.host, '127.0.0.1');
    assert.equal(client.cfg.port, 19332);
    assert.equal(client.cfg.user, 'rpcu');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('TL-05: algoAPI buildEndpoints preserves TLS and blocks URL/path traversal', () => {
  const stubs = {
    'socket.io-client': () => ({}),
    axios: { get: async () => ({ data: [] }) },
    'bignumber.js': BigNumber,
    './orderbook.js': class {},
    './client.js': { createLitecoinClient: () => ({}), createBitcoinClient: () => ({}) },
    './tradelayer.js/src/walletInterface.js': {},
  };
  delete require.cache[require.resolve('../algoAPI.js')];
  const { buildEndpoints, validateNetworkParam } = withStubbedRequires(stubs, () => require('../algoAPI.js'));

  // HTTPS/WSS must not be silently downgraded to plaintext HTTP/WS
  assert.deepEqual(buildEndpoints('https://api.tradelayer.org', 443), {
    apiUrl: 'https://api.tradelayer.org:443',
    wsUrl: 'wss://api.tradelayer.org:443/ws',
  });
  assert.deepEqual(buildEndpoints('wss://api.tradelayer.org', 3001), {
    apiUrl: 'https://api.tradelayer.org:3001',
    wsUrl: 'wss://api.tradelayer.org:3001/ws',
  });
  assert.deepEqual(buildEndpoints('127.0.0.1', 3001), {
    apiUrl: 'http://127.0.0.1:3001',
    wsUrl: 'ws://127.0.0.1:3001/ws',
  });

  // Malicious URLs / ports / network path traversal rejected
  assert.throws(() => buildEndpoints('https://user:pass@example.com', 443), /credentials/);
  assert.throws(() => buildEndpoints('http://example.com/evil', 3001), /path/);
  assert.throws(() => buildEndpoints('http://example.com?a=1', 3001), /query/);
  assert.throws(() => buildEndpoints('127.0.0.1', 0), /Invalid port/);
  assert.throws(() => buildEndpoints('127.0.0.1', 99999), /Invalid port/);

  assert.equal(validateNetworkParam('LTCTEST'), 'LTCTEST');
  assert.throws(() => validateNetworkParam('../admin'), /Invalid network/);
  assert.throws(() => validateNetworkParam('LTC?x=1'), /Invalid network/);
  assert.throws(() => validateNetworkParam('LTC/../../x'), /Invalid network/);
});

/* ============================================================================
 * TL-06: FundingManager negative/NaN/aliasing/drift & litecoreTxBuilder UTXO math
 * ========================================================================== */
test('TL-06: FundingManager prevents negative balance minting, NaN poisoning, and lock aliasing', () => {
  const { FundingManager } = require('../fundingManager.js');
  const fm = new FundingManager();
  fm.setConfirmedLtc(1.0);
  fm.setContractCapacity(3, 10);

  // Negative & NaN & Infinity requests must fail closed
  assert.equal(fm.canAfford({ ltc: -100 }), false);
  assert.equal(fm.reserve({ ltc: -100 }), null);
  assert.equal(fm.canAfford({ ltc: NaN }), false);
  assert.equal(fm.reserve({ ltc: NaN }), null);
  assert.equal(fm.canAfford({ ltc: Infinity }), false);
  assert.equal(fm.canAfford({ contracts: { 3: -5 } }), false);
  assert.equal(fm.canAfford({ contracts: JSON.parse('{"__proto__": 1}') }), false);
  assert.equal(fm.canAfford({ contracts: { constructor: 1 } }), false);
  assert.equal(fm.availableLtc, 1.0);

  assert.throws(() => fm.setConfirmedLtc(-1), RangeError);
  assert.throws(() => fm.setConfirmedLtc(NaN), RangeError);
  assert.throws(() => fm.setContractCapacity(-1, 5), RangeError);

  // Exact arithmetic prevents IEEE-754 float drift (0.1 + 0.2 - 0.3)
  const l1 = fm.reserve({ ltc: 0.1 });
  const l2 = fm.reserve({ ltc: 0.2 });
  assert.equal(fm.availableLtc, 0.7);
  fm.release(l1);
  fm.release(l2);
  assert.equal(fm.availableLtc, 1.0);

  // Post-reserve mutation of caller contracts object cannot corrupt accounting
  const contracts = { 3: 4 };
  const l3 = fm.reserve({ ltc: 0.5, contracts });
  assert.ok(l3);
  contracts[3] = 999; // attempt post-reserve mutation
  fm.release(l3);
  assert.equal(fm.getAvailableContract(3), 10);
  assert.equal(fm.availableLtc, 1.0);

  // Negative extraFeeLtc in commit must throw
  const l4 = fm.reserve({ ltc: 0.2 });
  assert.throws(() => fm.commit(l4, { extraFeeLtc: -10 }), RangeError);
  fm.commit(l4, { extraFeeLtc: 0.05 });
  assert.equal(fm.availableLtc, 0.75);
});

test('TL-06: litecoreTxBuilder fixes getEnoughInputs2 double-counting, insufficient funds, and prototype lookup', () => {
  const stubs = {
    'bitcore-lib-ltc': {},
    'bignumber.js': BigNumber,
    'bitcoinjs-lib': { payments: {}, Psbt: {}, Transaction: {} },
    ecpair: { ECPairFactory: () => ({}) },
    'tiny-secp256k1': {},
  };
  delete require.cache[require.resolve('../litecoreTxBuilder.js')];
  const { getEnoughInputs2, formatAmount, getNetworkConfig } = withStubbedRequires(
    stubs,
    () => require('../litecoreTxBuilder.js')
  );

  // Previously, 5 UTXOs of 0.1 LTC falsely appeared to sum > 0.45 after 3 iterations due to cumulative double-counting
  const utxos = [
    { txid: 'a'.repeat(64), vout: 0, amount: 0.1 },
    { txid: 'b'.repeat(64), vout: 0, amount: 0.1 },
    { txid: 'c'.repeat(64), vout: 0, amount: 0.1 },
    { txid: 'd'.repeat(64), vout: 0, amount: 0.1 },
    { txid: 'e'.repeat(64), vout: 0, amount: 0.1 },
  ];
  const sel = getEnoughInputs2(utxos, 0.45);
  assert.equal(sel.finalInputs.length, 5);
  assert.equal(sel.amountSum, 0.5);

  // Insufficient funds must throw instead of silently returning short inputs
  assert.throws(() => getEnoughInputs2(utxos, 0.6), /Insufficient UTXO funds/);
  assert.throws(() => getEnoughInputs2(utxos, -1), RangeError);
  assert.throws(() => getEnoughInputs2(utxos, NaN), RangeError);

  // formatAmount rejects invalid values
  assert.equal(formatAmount(0.123456789), '0.12345678');
  assert.throws(() => formatAmount(-0.01), RangeError);
  assert.throws(() => formatAmount(NaN), RangeError);

  // getNetworkConfig blocks Object.prototype lookup
  assert.equal(getNetworkConfig('LTCTEST').bech32, 'tltc');
  assert.throws(() => getNetworkConfig('toString'), /Unsupported network code/);
  assert.throws(() => getNetworkConfig('constructor'), /Unsupported network code/);
});

/* ============================================================================
 * TL-02 & TL-03: PSBT verification, blind-signing prevention, no WIF leak/dump
 * ========================================================================== */
test('TL-03: psbtGuard parses real PSBT, detects buyer tampering, and blocks seller blind-sign attacks', () => {
  const { parsePsbtHex, extractUnsignedTxHex, verifyBuyerPsbtUnchanged, verifySellerPsbt } = require('../psbtGuard.js');

  const commitTxid = '11'.repeat(32);
  const buyerUtxoTxid = '22'.repeat(32);
  const sellerWalletUtxoTxid = '33'.repeat(32);
  const multisigScript = '0020' + 'aa'.repeat(32);
  const buyerScript = '0014' + 'bb'.repeat(20);
  const sellerScript = '0014' + 'cc'.repeat(20);
  const attackerScript = '0014' + 'dd'.repeat(20);
  const tlOpReturn = makeOpReturnScriptHex('tl30,100,0,50000,1,0');

  // 1) Valid swap PSBT
  const validPsbtHex = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: buyerUtxoTxid, vout: 1, witnessUtxo: { valueSats: 500_000n, scriptPubKeyHex: buyerScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 390_000n, scriptPubKeyHex: buyerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });

  // Same unsigned tx + counterparty partialSig -> buyer verification succeeds
  const cosignedPsbtHex = buildTestPsbtHex({
    inputs: [
      {
        txid: commitTxid, vout: 0,
        witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript },
        partialSig: { pubkeyHex: '02' + '11'.repeat(32), sigHex: '3044' + '22'.repeat(68) },
      },
      { txid: buyerUtxoTxid, vout: 1, witnessUtxo: { valueSats: 500_000n, scriptPubKeyHex: buyerScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 390_000n, scriptPubKeyHex: buyerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  const expectedUnsigned = extractUnsignedTxHex(validPsbtHex);
  assert.ok(verifyBuyerPsbtUnchanged(expectedUnsigned, cosignedPsbtHex));

  // Counterparty redirects buyer change output -> buyer MUST refuse to sign
  const tamperedBuyerPsbtHex = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: buyerUtxoTxid, vout: 1, witnessUtxo: { valueSats: 500_000n, scriptPubKeyHex: buyerScript } },
    ],
    outputs: [
      { valueSats: 590_000n, scriptPubKeyHex: attackerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  assert.throws(() => verifyBuyerPsbtUnchanged(expectedUnsigned, tamperedBuyerPsbtHex), /modified unsigned transaction/);

  // 2) Seller verification succeeds on valid PSBT
  const verified = verifySellerPsbt({
    psbtHex: validPsbtHex,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
    forbiddenOutpoints: [{ txid: sellerWalletUtxoTxid, vout: 0 }],
    forbiddenScripts: [sellerScript],
    expectedOpReturnPrefixHex: '746c',
    minSellerPayoutSats: 200_000n,
    sellerScriptPubKeyHex: sellerScript,
  });
  assert.equal(verified.feeSats, 10_000n);

  // Attack A: Buyer injects an unauthorized seller wallet UTXO to drain seller wallet
  const drainOutpointPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: sellerWalletUtxoTxid, vout: 0, witnessUtxo: { valueSats: 5_000_000n, scriptPubKeyHex: buyerScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 4_890_000n, scriptPubKeyHex: attackerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  assert.throws(() => verifySellerPsbt({
    psbtHex: drainOutpointPsbt,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
    forbiddenOutpoints: [{ txid: sellerWalletUtxoTxid, vout: 0 }],
    forbiddenScripts: [sellerScript],
  }), /Unauthorized seller wallet UTXO/);

  // Attack B: Buyer injects an input spending seller's wallet scriptPubKey
  const drainScriptPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: '44'.repeat(32), vout: 2, witnessUtxo: { valueSats: 5_000_000n, scriptPubKeyHex: sellerScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 4_890_000n, scriptPubKeyHex: attackerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  assert.throws(() => verifySellerPsbt({
    psbtHex: drainScriptPsbt,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
    forbiddenScripts: [sellerScript],
  }), /spending seller wallet scriptPubKey/);

  // Attack C: Excessive miner fee burn
  const feeBurnPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 5_000_000n, scriptPubKeyHex: multisigScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  assert.throws(() => verifySellerPsbt({
    psbtHex: feeBurnPsbt,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
    maxFeeSats: 100_000n,
  }), /exceeds maximum allowed/);

  // Attack D: Underpaid seller LTC payout
  assert.throws(() => verifySellerPsbt({
    psbtHex: validPsbtHex,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
    minSellerPayoutSats: 250_000n,
    sellerScriptPubKeyHex: sellerScript,
  }), /below expected/);

  // Attack E: Missing TradeLayer OP_RETURN
  const noOpReturnPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
    ],
    outputs: [
      { valueSats: 90_000n, scriptPubKeyHex: sellerScript },
    ],
  });
  assert.throws(() => verifySellerPsbt({
    psbtHex: noOpReturnPsbt,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
  }), /OP_RETURN/);

  // Attack F: Missing witnessUtxo/nonWitnessUtxo on input (fee-hiding)
  const missingMetaPsbt = buildTestPsbtHex({
    inputs: [{ txid: commitTxid, vout: 0 }],
    outputs: [{ valueSats: 90_000n, scriptPubKeyHex: sellerScript }, { valueSats: 0n, scriptPubKeyHex: tlOpReturn }],
  });
  assert.throws(() => verifySellerPsbt({
    psbtHex: missingMetaPsbt,
    expectedCommitUtxo: { txid: commitTxid, vout: 0, scriptPubKey: multisigScript },
  }), /missing witnessUtxo/);
});

test('TL-02 & TL-03: BuySwapper never dumps/logs WIF and rejects tampered PSBT or spoofed peer', async () => {
  let signCalled = false;
  let dumpPrivKeyCalled = false;
  const mockSignedHex = '0200000001deadbeef';

  const stubs = {
    'bitcore-lib-ltc': {},
    './tradelayer.js/src/txEncoder.js': {},
    'bignumber.js': BigNumber,
    './litecoreTxBuilder': {
      buildLitecoinTransaction: async () => ({}),
      buildTokenTradeTransaction: async () => ({}),
      buildFuturesTransaction: async () => ({}),
      getUTXOFromCommit: async () => ({}),
      signPsbtRawTx: async (opts) => {
        signCalled = true;
        assert.equal(opts.wif, undefined, 'WIF must never be passed to signPsbtRawTx');
        return { data: { psbtHex: opts.psbtHex, isFinished: true, hex: mockSignedHex } };
      },
    },
    './tradelayer.js/src/walletInterface.js': {},
    'bitcoinjs-lib': { Psbt: {} },
  };

  delete require.cache[require.resolve('../buyer.js')];
  const BuySwapper = withStubbedRequires(stubs, () => require('../buyer.js'));
  const { extractUnsignedTxHex } = require('../psbtGuard.js');

  const commitTxid = '11'.repeat(32);
  const multisigScript = '0020' + 'aa'.repeat(32);
  const buyerScript = '0014' + 'bb'.repeat(20);
  const attackerScript = '0014' + 'dd'.repeat(20);
  const tlOpReturn = makeOpReturnScriptHex('tl30,100');

  const validPsbt = buildTestPsbtHex({
    inputs: [{ txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } }],
    outputs: [{ valueSats: 90_000n, scriptPubKeyHex: buyerScript }, { valueSats: 0n, scriptPubKeyHex: tlOpReturn }],
  });
  const tamperedPsbt = buildTestPsbtHex({
    inputs: [{ txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } }],
    outputs: [{ valueSats: 90_000n, scriptPubKeyHex: attackerScript }, { valueSats: 0n, scriptPubKeyHex: tlOpReturn }],
  });

  const makeMockClient = () => ({
    getRawTransaction: (_id, _v, cb) => cb(null, {}),
    getBlock: (_h, cb) => cb(null, {}),
    createRawTransaction: (_i, _o, cb) => cb(null, ''),
    cmd: (method, ...args) => {
      const cb = args[args.length - 1];
      if (method === 'dumpprivkey') { dumpPrivKeyCalled = true; return cb(new Error('FORBIDDEN')); }
      if (method === 'sendrawtransaction') return cb(null, 'ab'.repeat(32));
      cb(null, {});
    },
  });

  const makeSocket = () => {
    const em = new EventEmitter();
    em.sent = [];
    const origEmit = em.emit.bind(em);
    em.emit = (ev, data) => { em.sent.push({ ev, data }); return origEmit(ev, data); };
    return em;
  };

  // Case 1: Tampered PSBT must terminate trade without signing
  const sock1 = makeSocket();
  const buyer1 = new BuySwapper(
    'SPOT', { props: {} },
    { socketId: 'buyer1', keypair: { address: 'tltc1buyer', pubkey: '02' + '11'.repeat(32) } },
    { socketId: 'seller1', keypair: { address: 'tltc1seller', pubkey: '03' + '22'.repeat(32) } },
    makeMockClient(), sock1, true, 'uuid-1'
  );
  buyer1._expectedUnsignedTxHex = extractUnsignedTxHex(validPsbt);
  await buyer1.onStep5('seller1', tamperedPsbt);
  const res1 = await buyer1.onReady();
  assert.equal(signCalled, false);
  assert.match(res1.error, /modified unsigned transaction/);

  // Case 2: Valid PSBT signs via wallet RPC (no dumpprivkey) and broadcasts signedPsbt.data.hex
  const sock2 = makeSocket();
  const buyer2 = new BuySwapper(
    'SPOT', { props: {} },
    { socketId: 'buyer1', keypair: { address: 'tltc1buyer', pubkey: '02' + '11'.repeat(32) } },
    { socketId: 'seller1', keypair: { address: 'tltc1seller', pubkey: '03' + '22'.repeat(32) } },
    makeMockClient(), sock2, true, 'uuid-2'
  );
  buyer2._expectedUnsignedTxHex = extractUnsignedTxHex(validPsbt);
  await buyer2.onStep5('seller1', validPsbt);
  const res2 = await buyer2.onReady();
  assert.equal(signCalled, true);
  assert.equal(dumpPrivKeyCalled, false);
  assert.equal(res2.data, 'ab'.repeat(32));
});

test('TL-02 & TL-03: SellSwapper rejects blind-sign wallet drain & RBF commit tx without dumping WIF', async () => {
  let signCalled = false;
  let dumpPrivKeyCalled = false;

  const commitTxid = '11'.repeat(32);
  const sellerWalletUtxoTxid = '33'.repeat(32);
  const multisigScript = '0020' + 'aa'.repeat(32);
  const sellerScript = '0014' + 'cc'.repeat(20);
  const attackerScript = '0014' + 'dd'.repeat(20);
  const tlOpReturn = makeOpReturnScriptHex('tl30,100');

  const stubs = {
    'bitcore-lib-ltc': {},
    './tradelayer.js/src/txEncoder.js': { encodeCommit: () => 'tl40,1,addr', encodeTransfer: () => 'tl22,1' },
    'bignumber.js': BigNumber,
    './litecoreTxBuilder': {
      buildLitecoinTransaction: async () => ({}),
      buildTokenTradeTransaction: async () => ({}),
      buildFuturesTransaction: async () => ({}),
      getUTXOFromCommit: async () => ({}),
      signPsbtRawTx: async (opts) => {
        signCalled = true;
        assert.equal(opts.wif, undefined);
        return { data: { psbtHex: opts.psbtHex, isFinished: false } };
      },
    },
    './tradelayer.js/src/walletInterface.js': {},
  };

  delete require.cache[require.resolve('../seller.js')];
  const SellSwapper = withStubbedRequires(stubs, () => require('../seller.js'));

  const mockClient = {
    getRawTransaction: (txid, _v, cb) => cb(null, { vin: [{ sequence: 0xfffffffd }] }), // RBF!
    getBlock: (_h, cb) => cb(null, {}),
    createRawTransaction: (_i, _o, cb) => cb(null, 'rawtxhex'),
    cmd: (method, ...args) => {
      const cb = args[args.length - 1];
      if (method === 'dumpprivkey') { dumpPrivKeyCalled = true; return cb(new Error('FORBIDDEN')); }
      if (method === 'addmultisigaddress') return cb(null, { address: 'tltc1ms', redeemScript: '5221' });
      if (method === 'validateaddress') {
        const addr = args[0];
        return cb(null, { isvalid: true, scriptPubKey: addr === 'tltc1ms' ? multisigScript : sellerScript });
      }
      if (method === 'listunspent') {
        return cb(null, [{ txid: sellerWalletUtxoTxid, vout: 0, amount: 5.0, scriptPubKey: sellerScript }]);
      }
      cb(null, {});
    },
  };

  const makeSeller = () => {
    const sock = new EventEmitter();
    const s = new SellSwapper(
      'SPOT',
      { props: { propIdDesired: 0, amountDesired: 0.002 } },
      { socketId: 'seller1', keypair: { address: 'tltc1seller', pubkey: '03' + '22'.repeat(32) } },
      { socketId: 'buyer1', keypair: { address: 'tltc1buyer', pubkey: '02' + '11'.repeat(32) } },
      mockClient, sock, true, 'uuid-s1'
    );
    s._commitUtxo = { txid: commitTxid, vout: 0, amount: 0.001, scriptPubKey: multisigScript };
    return s;
  };

  // Attack 1: Buyer injects seller's wallet UTXO into PSBT
  const s1 = makeSeller();
  const drainPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: sellerWalletUtxoTxid, vout: 0, witnessUtxo: { valueSats: 500_000_000n, scriptPubKeyHex: sellerScript } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 499_890_000n, scriptPubKeyHex: attackerScript },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  await s1.onStep4('buyer1', drainPsbt, '');
  const res1 = await s1.onReady();
  assert.equal(signCalled, false);
  assert.equal(dumpPrivKeyCalled, false);
  assert.equal(s1._step4InFlight, false);
  assert.match(res1.error, /Unauthorized seller wallet UTXO/);

  // Attack 2: RBF commitTxId rejected
  const s2 = makeSeller();
  const goodPsbt = buildTestPsbtHex({
    inputs: [
      { txid: commitTxid, vout: 0, witnessUtxo: { valueSats: 100_000n, scriptPubKeyHex: multisigScript } },
      { txid: '22'.repeat(32), vout: 0, witnessUtxo: { valueSats: 200_000n, scriptPubKeyHex: '0014' + 'bb'.repeat(20) } },
    ],
    outputs: [
      { valueSats: 200_000n, scriptPubKeyHex: sellerScript },
      { valueSats: 90_000n, scriptPubKeyHex: '0014' + 'bb'.repeat(20) },
      { valueSats: 0n, scriptPubKeyHex: tlOpReturn },
    ],
  });
  await s2.onStep4('buyer1', goodPsbt, '99'.repeat(32));
  const res2 = await s2.onReady();
  assert.equal(signCalled, false);
  assert.match(res2.error, /RBF-enabled/);

  // Legitimate PSBT passes verification and signs cleanly via wallet RPC (no WIF dump)
  const s3 = makeSeller();
  await s3.onStep4('buyer1', goodPsbt, '');
  assert.equal(signCalled, true);
  assert.equal(dumpPrivKeyCalled, false);
  assert.equal(s3._step4InFlight, false);
  s3.terminateTrade('cleanup');
});

/* ============================================================================
 * TL-07: txEncoder.js delimiter injection & precision/negative validation
 * ========================================================================== */
test('TL-07: txEncoder blocks delimiter injection, negative/NaN amounts, and overflow', () => {
  delete require.cache[require.resolve('../txEncoder.js')];
  const Encode = withStubbedRequires({ 'bignumber.js': BigNumber }, () => require('../txEncoder.js'));

  // Valid encoding works (1.5 * 1e8 = 150000000 = '2hb0qo' in base36)
  assert.equal(Encode.encodeCommit({ propertyId: 5, amount: 1.5, channelAddress: 'tltc1qvalidaddr' }), 'tl45,2hb0qo,tltc1qvalidaddr');
  assert.equal(Encode.encodeSend({ sendAll: false, address: 'tltc1qabc', propertyId: 1, amount: 10 }), 'tl20;tltc1qabc;1;a');

  // Sub-satoshi precision floored cleanly (no decimal point in base36 output!)
  const commitOut = Encode.encodeCommit({ propertyId: 1, amount: 0.000000019, channelAddress: 'tltc1qvalidaddr' });
  assert.equal(commitOut.includes('.'), false);

  // Delimiter injection rejected
  assert.throws(() => Encode.encodeSend({ sendAll: true, address: 'addr;injected' }), /Invalid characters/);
  assert.throws(() => Encode.encodeCommit({ propertyId: 1, amount: 1, channelAddress: 'addr,1,evil' }), /Invalid characters/);
  assert.throws(() => Encode.encodeTokenIssue({
    initialAmount: 100, ticker: 'BAD,TICKER', whitelists: [], managed: false, backupAddress: 'addr', nft: false,
  }), /Invalid characters/);
  assert.throws(() => Encode.encodeBatchMoveZkRollup({
    proof: 'ok|injected', payments: [], miscLogic: {}, miscData: {},
  }), /Invalid characters/);

  // Negative & NaN & Infinity amounts rejected
  assert.throws(() => Encode.encodeCommit({ propertyId: 1, amount: -5, channelAddress: 'addr' }), RangeError);
  assert.throws(() => Encode.encodeCommit({ propertyId: 1, amount: NaN, channelAddress: 'addr' }), RangeError);
  assert.throws(() => Encode.encodeSend({ sendAll: false, address: 'addr', propertyId: 1, amount: -1 }), RangeError);
  assert.throws(() => Encode.encodeWithdrawal({
    amountOffered: -1, withdrawAll: 0, propertyId: 1, column: 0, channelAddress: 'addr',
  }), RangeError);
});

/* ============================================================================
 * TL-08: verifymessage.js & analyzepsbt.js verification fixes
 * ========================================================================== */
test('TL-08: verifymessage passes positional args and fails closed', async () => {
  delete require.cache[require.resolve('../verifymessage.js')];
  const { verifySignature } = withStubbedRequires(
    { './client.js': { createLitecoinClient: () => { throw new Error('unused'); } } },
    () => require('../verifymessage.js')
  );

  let captured = null;
  const mockClient = {
    cmd(method, address, signature, message, cb) {
      captured = { method, address, signature, message };
      cb(null, signature === 'GOOD_SIG');
    },
  };

  assert.equal(await verifySignature('tltc1abc', 'GOOD_SIG', 'hello', mockClient), true);
  assert.deepEqual(captured, { method: 'verifymessage', address: 'tltc1abc', signature: 'GOOD_SIG', message: 'hello' });
  assert.equal(await verifySignature('tltc1abc', 'BAD_SIG', 'hello', mockClient), false);
  assert.equal(await verifySignature('', 'GOOD_SIG', 'hello', mockClient), false);
  assert.equal(await verifySignature('tltc1abc', '', 'hello', mockClient), false);
});

test('TL-08: analyzepsbt verifySignature enforces 32-byte sighash and valid hex', () => {
  delete require.cache[require.resolve('../analyzepsbt.js')];
  const { verifySignature } = withStubbedRequires({
    'bitcoinjs-lib': { Psbt: {}, payments: {} },
    ecpair: { ECPairFactory: () => ({ fromPublicKey: () => ({ verify: () => true }) }) },
    'tiny-secp256k1': {},
  }, () => require('../analyzepsbt.js'));

  assert.equal(verifySignature('02' + '11'.repeat(32), '3044', 'not-a-32-byte-buffer'), false);
  assert.equal(verifySignature('02' + '11'.repeat(32), '3044', Buffer.alloc(16)), false);
  assert.equal(verifySignature('nothex', '3044', Buffer.alloc(32)), false);
  assert.equal(verifySignature('02' + '11'.repeat(32), '3044', Buffer.alloc(32)), true);
});

/* ============================================================================
 * TL-09: Setup scripts security hygiene
 * ========================================================================== */
test('TL-09: setup scripts have no hardcoded user/pass, no dumpwallet, and no plaintext password echo', () => {
  const lin = fs.readFileSync(path.join(ROOT, 'setup-lin.sh'), 'utf8');
  const linLtc = fs.readFileSync(path.join(ROOT, 'setup-lin-ltc.sh'), 'utf8');
  const win = fs.readFileSync(path.join(ROOT, 'setup-win.bat'), 'utf8');
  const winLtc = fs.readFileSync(path.join(ROOT, 'setup-win-ltc.bat'), 'utf8');
  const addrSh = fs.readFileSync(path.join(ROOT, 'address.sh'), 'utf8');

  assert.doesNotMatch(lin, /RPC_PASS="pass"/);
  assert.doesNotMatch(lin, /\$RPC_USER:\$RPC_PASS/);
  assert.match(lin, /chmod 600/);
  assert.match(lin, /umask 077/);

  assert.doesNotMatch(linLtc, /dumpwallet/);
  assert.doesNotMatch(linLtc, /rpcpassword=pass/);
  assert.doesNotMatch(linLtc, /chmod 755/);
  assert.match(linLtc, /chmod 700/);
  assert.match(linLtc, /chmod 600/);

  assert.doesNotMatch(win, /set "RPC_PASS=pass"/i);
  assert.doesNotMatch(win, /%RPC_USER%:%RPC_PASS%/);
  assert.match(win, /\$env:BITCOIN_URL/);

  assert.doesNotMatch(winLtc, /RPC_PASS=pass|rpcpassword=pass/i);

  assert.match(addrSh, /set -euo pipefail/);
  assert.match(addrSh, /umask 077/);
  assert.match(addrSh, /chmod 600 \.env/);
});

/* ============================================================================
 * TL-10: listener.js refuses insecure WIF transport & handles network errors safely
 * ========================================================================== */
test('TL-10: listener.js refuses non-loopback HTTP WIF transmission and handles missing response safely', async () => {
  const mockAxios = {
    defaults: {},
    post: async () => { throw new Error('ECONNREFUSED'); },
  };
  delete require.cache[require.resolve('../listener.js')];
  const listener = withStubbedRequires({ axios: mockAxios }, () => require('../listener.js'));

  assert.throws(
    () => listener.signPsbt({ wif: 'cFakeWif' }, '70736274ff'),
    /explicit HTTPS or loopback/
  );
  assert.throws(
    () => listener.signPsbt({ wif: 'cFakeWif' }, '70736274ff', 'http://192.168.1.50:3000'),
    /non-loopback insecure transport/
  );
  await assert.rejects(
    () => listener.signPsbt({ wif: 'cFakeWif' }, '70736274ff', 'http://127.0.0.1:3000'),
    /ECONNREFUSED/
  );
  await assert.rejects(
    () => listener.sendTx('deadbeef'),
    /ECONNREFUSED/
  );
});

test('TL-03: psbtGuard parses real TradeLayer PSBT fixture & OrderbookSession blocks self-matched swaps', async () => {
  const { parsePsbtHex } = require('../psbtGuard.js');
  const decodeSrc = fs.readFileSync(path.join(ROOT, 'decodeTest.js'), 'utf8');
  const m = decodeSrc.match(/psbtHex\s*=\s*"([0-9a-fA-F]+)"/);
  assert.ok(m, 'decodeTest.js should contain example PSBT hex');
  const parsed = parsePsbtHex(m[1]);
  assert.equal(parsed.tx.inputs.length, 2);
  assert.equal(parsed.tx.outputs.length, 3);
  assert.ok(parsed.inputMaps[0].witnessUtxo);
  assert.ok(parsed.inputMaps[1].witnessUtxo);

  // OrderbookSession must ignore self-matched (buyer === seller) and uninitialized swaps
  let buyCalled = false;
  let sellCalled = false;
  const stubs = {
    './seller.js': class { constructor() { sellCalled = true; } async onReady() { return {}; } },
    './buyer.js': class { constructor() { buyCalled = true; } async onReady() { return {}; } },
    'bignumber.js': BigNumber,
  };
  delete require.cache[require.resolve('../orderbook.js')];
  const OrderbookSession = withStubbedRequires(stubs, () => require('../orderbook.js'));
  const sock = new EventEmitter();
  const mockClient = { cmd: (_m, cb) => cb(null, []) };
  new OrderbookSession(sock, { keypair: { address: 'tltc1me' }, otherAddrs: [] }, mockClient, true);

  // Self-match attempt
  sock.emit('new-channel', {
    tradeInfo: {
      type: 'SPOT',
      buyer: { keypair: { address: 'tltc1me' } },
      seller: { keypair: { address: 'tltc1me' } },
    },
  });
  await new Promise(r => setImmediate(r));
  assert.equal(buyCalled, false);
  assert.equal(sellCalled, false);
});
