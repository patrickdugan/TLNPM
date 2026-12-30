'use strict';

// Load exchange credentials from environment variables instead of hardcoding secrets.
const apiKey = process.env.BINANCE_API_KEY || '';
const secret = process.env.BINANCE_API_SECRET || '';

module.exports = { apiKey, secret };