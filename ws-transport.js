/* ws-transport.js — pure WS, spam-safe, parity-preserving */
'use strict';

const { EventEmitter } = require('events');
const WS = (typeof WebSocket !== 'undefined') ? WebSocket : require('ws');

const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB inbound frame cap
const MAX_EVENT_NAME_LEN = 256;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_WS_PROTOCOLS = new Set(['ws:', 'wss:']);

/* -------- OUTBOUND FILTERS ---------- */
/* Local-only events your app used to keep off the wire. 
   (Expanded minimally to match prior behavior and your notes.) */
const OUTBOUND_BLOCKLIST = new Set([
  // lifecycle / diagnostics
  'connected', 'connect', 'disconnect', 'reconnect', 'message', 'error', 'ws-error',
  // local bus/order lifecycle
  'order:saved', 'order:error', 'placed-orders', 'orders:placed',
  // misc keepalives
  'ping', 'pong'
]);

/* Only these go to server by default. */
const SERVER_EVENTS = new Set([
  'new-order',
  'update-orderbook',
  'close-order',
  'many-orders',
  'disconnect',
  'orderbook:join',
  'orderbook:leave'
]);

/* Auto-once these inbound events to prevent per-request leaks (unless handler.persist=true) */
const AUTO_ONCE_EVENTS = new Set(['order:saved', 'order:error']);

/* ------------------------------------ */

function _emitLocal(em, ev, payload) {
  try { EventEmitter.prototype.emit.call(em, ev, payload); } catch {}
}

function validateWsUrl(target) {
  if (typeof target !== 'string' || target.length === 0 || /[\r\n\0]/.test(target)) {
    throw new Error('Invalid WebSocket URL');
  }
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error(`Malformed WebSocket URL: ${target}`);
  }
  if (!ALLOWED_WS_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('WebSocket URL must not embed credentials');
  }
  return parsed.toString();
}

function safeParse(s) {
  if (typeof s !== 'string') return null;
  if (Buffer.byteLength(s, 'utf8') > MAX_FRAME_BYTES) return null;
  try {
    return JSON.parse(s, (key, value) => (DANGEROUS_KEYS.has(key) ? undefined : value));
  } catch {
    return null;
  }
}

function safeMergeObjects(base, extra) {
  const out = {};
  for (const src of [base, extra]) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (!DANGEROUS_KEYS.has(k)) {
        out[k] = v;
      }
    }
  }
  return out;
}

class WsTransport extends EventEmitter {
  /**
   * @param {string|object} arg  url or { url, headers?, pingMs?, WebSocket? }
   * @param {object} [opts]
   * @param {string} [network]
   */
  constructor(arg, opts = {}, network) {
    super();
    const cfg = (typeof arg === 'string') ? { url: arg, ...opts } : { ...(arg || {}), ...(opts || {}) };
    this.url = cfg.url || null;
    this.opts = {
      headers: cfg.headers,
      pingMs: cfg.pingMs || 0,
      maxPayload: cfg.maxPayload || MAX_FRAME_BYTES,
      WebSocket: cfg.WebSocket || WS,
    };

    /** @type {WebSocket|null} */
    this.ws = null;

    // Prevent duplicate inbound bridges and track listener identity (event -> Map<origFn, attachedFn>)
    this._bridgeBound = false;
    this._listenerMap = new Map();
    this.network = network !== undefined ? network : cfg.network;
    this.setMaxListeners(0); // allow many, we'll handle cleanup ourselves
  }

  /* ---- listener anti-spam layer ---- */
  on(event, handler)  { return this._dedupAdd(event, handler, false); }
  addListener(event, handler) { return this._dedupAdd(event, handler, false); }
  once(event, handler){ return this._dedupAdd(event, handler, true); }

  off(event, handler) {
    if (!event || typeof event !== 'string') return this;

    const map = this._listenerMap.get(event);

    // Case 1: remove all listeners for this event when no handler provided
    if (handler == null) {
      if (map && map.size) {
        for (const attached of Array.from(map.values())) {
          if (typeof attached === 'function') {
            EventEmitter.prototype.removeListener.call(this, event, attached);
          }
        }
        map.clear();
      }
      this._listenerMap.delete(event);
      EventEmitter.prototype.removeAllListeners.call(this, event);
      return this;
    }

    // Case 2: handler provided but not a function -> no-op (avoid Node ERR_INVALID_ARG_TYPE)
    const orig = handler.__orig || handler;
    if (typeof orig !== 'function') {
      if (map) {
        map.delete(handler);
        map.delete(orig);
        if (!map.size) this._listenerMap.delete(event);
      }
      return this;
    }

    // Normal path: remove the exact attached function from EventEmitter without recursion
    const attached = map ? (map.get(orig) || map.get(handler) || handler) : handler;
    if (typeof attached === 'function') {
      EventEmitter.prototype.removeListener.call(this, event, attached);
    }
    if (attached !== orig) {
      EventEmitter.prototype.removeListener.call(this, event, orig);
    }
    if (map) {
      map.delete(orig);
      map.delete(handler);
      if (!map.size) this._listenerMap.delete(event);
    }
    return this;
  }

  removeListener(event, handler) { return this.off(event, handler); }

  _dedupAdd(event, handler, forceOnce) {
    if (typeof event !== 'string' || typeof handler !== 'function') return this;

    // If auto-once target and handler not marked persistent, wrap it
    let fn = handler;
    const shouldOnce = forceOnce || (AUTO_ONCE_EVENTS.has(event) && !handler?.persist);
    if (shouldOnce) {
      const wrapped = (...args) => { this.off(event, wrapped); handler(...args); };
      Object.defineProperty(wrapped, '__orig', { value: handler });
      fn = wrapped;
    }

    // De-duplicate by original function identity
    const key = fn.__orig || fn;
    let map = this._listenerMap.get(event);
    if (!map) {
      map = new Map();
      this._listenerMap.set(event, map);
    }
    if (map.has(key)) return this; // already attached
    map.set(key, fn);

    return EventEmitter.prototype.on.call(this, event, fn);
  }

  /* ---- connection ---- */

  /**
   * Connects to WebSocket. If url omitted, uses ctor url.
   * Resolves on 'open', rejects on error/close before open.
   */
  connect(url) {
    const rawTarget = url || this.url;
    if (!rawTarget) return Promise.reject(new Error('WebSocket URL not provided'));

    let target;
    try {
      target = validateWsUrl(rawTarget);
    } catch (err) {
      return Promise.reject(err);
    }

    const WsCtor = this.opts.WebSocket || WS;

    // Already open?
    if (this.ws && this.ws.readyState === (WsCtor.OPEN || 1)) return Promise.resolve();

    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        const isNativeBrowserWs =
          (typeof window !== 'undefined') ||
          (typeof globalThis.WebSocket !== 'undefined' && WsCtor === globalThis.WebSocket);

        const ws = isNativeBrowserWs
          ? new WsCtor(target)
          : new WsCtor(target, { headers: this.opts.headers, maxPayload: this.opts.maxPayload });

        this.ws = ws;
        this._bridgeBound = false;

        const handleMessage = (raw) => {
          // Enforce size cap before decoding
          const dataPayload = (raw && typeof raw === 'object' && raw.data !== undefined) ? raw.data : raw;
          if (Buffer.isBuffer(dataPayload) || dataPayload instanceof Uint8Array) {
            if (dataPayload.byteLength > this.opts.maxPayload) return;
          } else if (typeof dataPayload === 'string') {
            if (Buffer.byteLength(dataPayload, 'utf8') > this.opts.maxPayload) return;
          }

          // --- normalize inbound raw/text ---
          const txt =
            typeof dataPayload === 'string'
              ? dataPayload
              : dataPayload?.toString?.();
          if (!txt) return;

          const frame = safeParse(txt);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
          if (
            typeof frame.event !== 'string' ||
            frame.event.length === 0 ||
            frame.event.length > MAX_EVENT_NAME_LEN ||
            DANGEROUS_KEYS.has(frame.event)
          ) {
            return;
          }

          const ev = frame.event;
          let norm = (frame.data !== undefined ? frame.data : frame);

          // --- flatten legacy <socketId>::swap frames safely (no prototype pollution) ---
          if (ev.endsWith('::swap')) {
            if (
              norm && typeof norm === 'object' && !Array.isArray(norm) &&
              'data' in norm && norm.data && typeof norm.data === 'object' && !Array.isArray(norm.data) &&
              norm.eventName === undefined && norm.socketId === undefined
            ) {
              norm = safeMergeObjects(norm, norm.data);
            }
          }

          _emitLocal(this, ev, norm);
          _emitLocal(this, 'message', { event: ev, data: norm });

          // clear one-time listeners
          if (AUTO_ONCE_EVENTS.has(ev)) {
            const map = this._listenerMap.get(ev);
            if (map && map.size) {
              for (const [orig] of Array.from(map.entries())) {
                if (!orig?.persist) this.off(ev, orig);
              }
            }
          }
        };

        ws.onopen = () => {
          this._bindBridgeOnce(ws, handleMessage);
          console.log('[WS] connected to', target);
          if (!settled) { settled = true; resolve(); }
          _emitLocal(this, 'connected', { url: target });
          _emitLocal(this, 'connect', { url: target });
        };

        this._bindBridgeOnce(ws, handleMessage);

        ws.onerror = (e) => {
          const err = e?.error instanceof Error ? e.error : new Error(e?.message || 'ws error');
          console.error('[WS] error', err);
          _emitLocal(this, 'ws-error', err);
          if (!settled && ws.readyState !== (WsCtor.OPEN || 1)) {
            settled = true; reject(err);
          }
        };

        ws.onclose = (ev) => {
          console.warn('[WS] closed');
          this._bridgeBound = false;
          _emitLocal(this, 'disconnect', { code: ev?.code, reason: ev?.reason });
          if (!settled) {
            settled = true;
            reject(new Error(`closed before open (${ev?.code || ''})`));
          }
        };
      } catch (e) {
        console.error('[WS] create error', e);
        reject(e);
      }
    });
  }

  _bindBridgeOnce(ws, handleMessage) {
    if (this._bridgeBound) return;
    this._bridgeBound = true;

    if (typeof ws.on === 'function') {
      ws.on('message', handleMessage);
    } else if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('message', handleMessage);
    } else {
      ws.onmessage = handleMessage;
    }
  }

  close(code = 1000, reason = 'client-close') { try { this.ws?.close(code, reason); } catch {} return this; }
  disconnect(code, reason) { return this.close(code, reason); }
  get isOpen() { return !!this.ws && this.ws.readyState === ((this.opts.WebSocket || WS).OPEN || 1); }

  /**
   * Transport.emit:
   * - keeps local-only events off the wire (OUTBOUND_BLOCKLIST)
   * - only whitelisted server events are sent
   * - everything else is local re-emit (no extra spam to server)
   */
  emit(event, payload = {}) {
    // local-only events
    if (OUTBOUND_BLOCKLIST.has(event)) {
      _emitLocal(this, event, payload);
      return this;
    }

    // allow dynamic namespaced swap events to go upstream
    const isServerEvent =
      SERVER_EVENTS.has(event) ||
      (typeof event === 'string' && event.endsWith('::swap'));

    if (!isServerEvent) {
      _emitLocal(this, event, payload);
      return this;
    }

    // send upstream
    if (!this.ws || this.ws.readyState !== 1) {
      _emitLocal(this, 'ws-drain', { event, payload });
      return this;
    }

    // inject network
    const frame = {
      event,
      ...safeMergeObjects(payload, null),
      network: this.network
    };

    try {
      this.ws.send(JSON.stringify(frame));
    } catch (e) {
      _emitLocal(this, 'ws-error', e);
    }

    return this;
  }
}

/* Factory kept for parity with your callers */
function createTransport(arg, opts = {}, network) {
  const url = (arg && typeof arg === 'object') ? arg.url : arg;
  const mergedOpts = (arg && typeof arg === 'object') ? { ...arg, ...opts } : (opts || {});
  return new WsTransport(url || null, mergedOpts, network);
}

module.exports = {
  WsTransport,
  createTransport,
  OUTBOUND_BLOCKLIST,
  MAX_FRAME_BYTES,
  validateWsUrl,
  safeParse,
  create: createTransport
};
module.exports.default = {
  WsTransport,
  createTransport,
  OUTBOUND_BLOCKLIST,
  MAX_FRAME_BYTES,
  validateWsUrl,
  safeParse,
  create: createTransport
};
