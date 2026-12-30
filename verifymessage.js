'use strict';

const util = require('util');
const { createLitecoinClient } = require('./client.js');

/**
 * Verify a signed message using the node's verifymessage RPC call.
 * Fails closed (returns false) on invalid inputs or RPC errors.
 *
 * @param {string} address - The address that signed the message.
 * @param {string} signature - The base64 signature to verify.
 * @param {string} message - The original message that was signed.
 * @param {object} [rpcClient] - Optional injected RPC client.
 * @returns {Promise<boolean>}
 */
const verifySignature = async (address, signature, message, rpcClient = null) => {
    if (
        typeof address !== 'string' || address.length === 0 ||
        typeof signature !== 'string' || signature.length === 0 ||
        typeof message !== 'string'
    ) {
        return false;
    }
    try {
        const client = rpcClient || createLitecoinClient(true);
        const verifyMessageAsync = util.promisify(client.cmd.bind(client, 'verifymessage'));
        const result = await verifyMessageAsync(address, signature, message);
        return result === true;
    } catch (error) {
        console.error(`Error verifying signature: ${error?.message || error}`);
        return false;
    }
};

module.exports = { verifySignature };

if (require.main === module) {
    (async () => {
        const address = process.env.VERIFY_ADDRESS || '';
        const signature = process.env.VERIFY_SIGNATURE || '';
        const message = process.env.VERIFY_MESSAGE || '';
        const ok = await verifySignature(address, signature, message);
        console.log(`Signature valid: ${ok}`);
    })();
}
