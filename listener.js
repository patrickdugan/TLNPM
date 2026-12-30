'use strict';

const axios = require('axios');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const REQUEST_OPTS = { timeout: 15000 };

function extractError(err) {
  return err?.response?.data?.error || err?.message || 'Wallet listener request failed';
}

function assertSafeSecretTransport(baseURL) {
  if (!baseURL || typeof baseURL !== 'string') {
    throw new Error('Refusing to transmit WIF without an explicit HTTPS or loopback baseURL');
  }
  const parsed = new URL(baseURL);
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Refusing to transmit WIF over non-loopback insecure transport: ${parsed.origin}`);
  }
}

module.exports = {
  createPayload(propertyId, amount) {
    return axios.post('/tl_createpayload_commit_tochannel', { propertyId, amount }, REQUEST_OPTS)
      .then(res => res.data)
      .catch(err => { throw new Error(extractError(err)); });
  },

  validateAddress(address) {
    return axios.post('/tl_validateaddress', { address }, REQUEST_OPTS)
      .then(res => res.data)
      .catch(err => { throw new Error(extractError(err)); });
  },

  sendTx(signedTx) {
    return axios.post('/tl_sendtx', { signedTx }, REQUEST_OPTS)
      .then(res => res.data)
      .catch(err => { throw new Error(extractError(err)); });
  },

  signPsbt(keypair, psbtHex, baseURL = axios.defaults?.baseURL) {
    assertSafeSecretTransport(baseURL);
    if (!keypair || typeof keypair.wif !== 'string' || keypair.wif.length === 0) {
      return Promise.reject(new Error('Missing WIF key material'));
    }
    if (typeof psbtHex !== 'string' || !/^[0-9a-fA-F]+$/.test(psbtHex) || psbtHex.length % 2 !== 0) {
      return Promise.reject(new Error('Invalid psbtHex'));
    }
    return axios.post('/tl_signPsbt', { wif: keypair.wif, psbtHex }, { ...REQUEST_OPTS, baseURL })
      .then(res => res.data)
      .catch(err => { throw new Error(extractError(err)); });
  }
};
