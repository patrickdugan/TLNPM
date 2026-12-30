// fundingManager.js
'use strict';

/**
 * Wallet-level funding manager.
 * Tracks LTC "credits" and optional contract-size reservations using exact
 * 8-decimal scaled integer arithmetic (satoshis) to avoid float drift and
 * negative/NaN accounting bypasses.
 */

const SCALE = 100_000_000n;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function toScaledUnits(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${label}: must be a finite non-negative number`);
  }
  const fixed = value.toFixed(8);
  const dot = fixed.indexOf('.');
  const whole = fixed.slice(0, dot);
  const frac = fixed.slice(dot + 1);
  return BigInt(whole) * SCALE + BigInt(frac);
}

function fromScaledUnits(units) {
  return Number(units) / Number(SCALE);
}

function parseContractId(idRaw) {
  if (typeof idRaw === 'string' && DANGEROUS_KEYS.has(idRaw)) {
    throw new RangeError(`Invalid contractId: ${idRaw}`);
  }
  const id = typeof idRaw === 'number' ? idRaw : Number(idRaw);
  if (!Number.isInteger(id) || id < 0) {
    throw new RangeError(`Invalid contractId: ${idRaw}`);
  }
  return id;
}

function normalizeRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new RangeError('Funding request must be an object');
  }
  const rawLtc = request.ltc === undefined ? 0 : request.ltc;
  const ltcUnits = toScaledUnits(rawLtc, 'ltc');

  const contractUnits = [];
  const contracts = request.contracts;
  if (contracts !== undefined && contracts !== null) {
    if (typeof contracts !== 'object' || Array.isArray(contracts)) {
      throw new RangeError('contracts must be a plain object');
    }
    for (const [idStr, size] of Object.entries(contracts)) {
      const id = parseContractId(idStr);
      const units = toScaledUnits(size, `contract[${idStr}] size`);
      contractUnits.push([id, units]);
    }
  }
  return { ltcUnits, contractUnits };
}

class FundingManager {
  constructor() {
    this._seq = 0;
    this._locks = new Map(); // lockId -> { ltcUnits: bigint, contractUnits: Array<[number, bigint]> }

    this._confirmedLtcUnits = 0n;   // from wallet scan
    this._reservedLtcUnits  = 0n;

    // optional per-contract notional/margin caps
    this._confirmedContracts = new Map(); // id -> bigint units
    this._reservedContracts  = new Map(); // id -> bigint units
  }

  /* ——— sync from wallet listener ——— */

  setConfirmedLtc(amount) {
    this._confirmedLtcUnits = toScaledUnits(amount, 'confirmedLtc');
  }

  setContractCapacity(contractId, size) {
    const id = parseContractId(contractId);
    this._confirmedContracts.set(id, toScaledUnits(size, 'contract capacity'));
  }

  /* ——— derived "available" ——— */

  get availableLtc() {
    const avail = this._confirmedLtcUnits - this._reservedLtcUnits;
    return fromScaledUnits(avail > 0n ? avail : 0n);
  }

  getAvailableContract(contractId) {
    const id = parseContractId(contractId);
    const have = this._confirmedContracts.get(id) || 0n;
    const res  = this._reservedContracts.get(id) || 0n;
    const avail = have - res;
    return fromScaledUnits(avail > 0n ? avail : 0n);
  }

  /* ——— core operations ——— */

  _canAffordNormalized({ ltcUnits, contractUnits }) {
    if (this._confirmedLtcUnits - this._reservedLtcUnits < ltcUnits) {
      return false;
    }

    for (const [id, units] of contractUnits) {
      const have = this._confirmedContracts.get(id) || 0n;
      const res  = this._reservedContracts.get(id) || 0n;
      if (have - res < units) return false;
    }
    return true;
  }

  canAfford(request = {}) {
    let normalized;
    try {
      normalized = normalizeRequest(request);
    } catch {
      return false;
    }
    return this._canAffordNormalized(normalized);
  }

  reserve(request = {}) {
    let normalized;
    try {
      normalized = normalizeRequest(request);
    } catch {
      return null;
    }
    if (!this._canAffordNormalized(normalized)) return null;

    this._seq += 1;
    const lockId = `lock-${this._seq}`;

    this._reservedLtcUnits += normalized.ltcUnits;

    for (const [id, units] of normalized.contractUnits) {
      const prev = this._reservedContracts.get(id) || 0n;
      this._reservedContracts.set(id, prev + units);
    }

    // Store immutable snapshot so post-reserve mutation by caller cannot corrupt release/commit
    this._locks.set(lockId, normalized);
    return lockId;
  }

  _applyDelta(lockId, fn) {
    const lock = this._locks.get(lockId);
    if (!lock) return;

    fn(lock);

    // clean up once applied
    this._locks.delete(lockId);
  }

  release(lockId) {
    this._applyDelta(lockId, ({ ltcUnits, contractUnits }) => {
      const nextLtc = this._reservedLtcUnits - ltcUnits;
      this._reservedLtcUnits = nextLtc > 0n ? nextLtc : 0n;
      for (const [id, units] of contractUnits) {
        const prev = this._reservedContracts.get(id) || 0n;
        const next = prev - units;
        if (next <= 0n) this._reservedContracts.delete(id);
        else this._reservedContracts.set(id, next);
      }
    });
  }

  // called when walletListener tells us the funding tx has "consumed" funds
  commit(lockId, { extraFeeLtc = 0 } = {}) {
    const extraFeeUnits = toScaledUnits(extraFeeLtc, 'extraFeeLtc');
    this._applyDelta(lockId, ({ ltcUnits, contractUnits }) => {
      // shift reserved -> confirmed spent
      const nextResLtc = this._reservedLtcUnits - ltcUnits;
      this._reservedLtcUnits = nextResLtc > 0n ? nextResLtc : 0n;

      const nextConfLtc = this._confirmedLtcUnits - (ltcUnits + extraFeeUnits);
      this._confirmedLtcUnits = nextConfLtc > 0n ? nextConfLtc : 0n;

      for (const [id, units] of contractUnits) {
        const prevConf = this._confirmedContracts.get(id) || 0n;
        const nextConf = prevConf - units;
        this._confirmedContracts.set(id, nextConf > 0n ? nextConf : 0n);

        const prevRes = this._reservedContracts.get(id) || 0n;
        const nextRes = prevRes - units;
        if (nextRes <= 0n) this._reservedContracts.delete(id);
        else this._reservedContracts.set(id, nextRes);
      }
    });
  }

  /**
   * Helper: reserve + run, then release/commit based on callback.
   * fn gets the lockId and should return { commit: boolean, extraFeeLtc? }.
   */
  async withReservation(request, fn) {
    const lockId = this.reserve(request);
    if (!lockId) throw new Error('Insufficient local capacity');

    try {
      const result = await fn(lockId);
      if (result && result.commit) {
        this.commit(lockId, { extraFeeLtc: result.extraFeeLtc || 0 });
      } else {
        this.release(lockId);
      }
      return result;
    } catch (e) {
      this.release(lockId);
      throw e;
    }
  }
}

module.exports = {
  FundingManager,
};
