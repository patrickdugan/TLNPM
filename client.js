'use strict';

const Litecoin = require('litecoin');
const Bitcoin = require('bitcoin');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSafeRpcValue(value, label) {
    if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_RE.test(value)) {
        throw new Error(`Invalid or missing RPC ${label}`);
    }
    return value;
}

function resolveRpcConfig(chainPrefix, defaultPort, overrides = {}) {
    const host = overrides.host ?? process.env[`${chainPrefix}_RPC_HOST`] ?? process.env.RPC_HOST ?? '127.0.0.1';
    assertSafeRpcValue(host, 'host');

    const allowRemote =
        overrides.allowRemote === true ||
        String(process.env.RPC_ALLOW_REMOTE || '').toLowerCase() === 'true';
    if (!allowRemote && !LOOPBACK_HOSTS.has(host.toLowerCase())) {
        throw new Error(`Refusing non-loopback plaintext RPC host "${host}" without allowRemote=true`);
    }

    const rawPort = overrides.port ?? process.env[`${chainPrefix}_RPC_PORT`] ?? process.env.RPC_PORT ?? defaultPort;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid RPC port: ${rawPort}`);
    }

    const user = overrides.user ?? process.env[`${chainPrefix}_RPC_USER`] ?? process.env.RPC_USER;
    const pass = overrides.pass ?? process.env[`${chainPrefix}_RPC_PASS`] ?? process.env.RPC_PASS;
    if (!user || !pass) {
        throw new Error(
            `Missing ${chainPrefix} RPC credentials: set ${chainPrefix}_RPC_USER/${chainPrefix}_RPC_PASS (or RPC_USER/RPC_PASS) or pass overrides`
        );
    }
    assertSafeRpcValue(user, 'user');
    assertSafeRpcValue(pass, 'pass');

    const rawTimeout = overrides.timeout ?? process.env.RPC_TIMEOUT_MS ?? 10000;
    const timeout = Number(rawTimeout);
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 300000) {
        throw new Error(`Invalid RPC timeout: ${rawTimeout}`);
    }

    return { host, port, user, pass, timeout };
}

const createLitecoinClient = (test = true, overrides = {}) => {
    const config = resolveRpcConfig('LTC', test ? 19332 : 9332, overrides);
    return new Litecoin.Client(config);
};

const createBitcoinClient = (test = true, overrides = {}) => {
    const config = resolveRpcConfig('BTC', test ? 18332 : 8332, overrides);
    return new Bitcoin.Client(config);
};

module.exports = { createLitecoinClient, createBitcoinClient, resolveRpcConfig };
