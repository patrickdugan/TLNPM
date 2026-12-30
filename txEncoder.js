'use strict';

const BigNumber = require('bignumber.js');

const marker = 'tl';
const DELIMITER_RE = /[,;|\r\n\0]/;

function assertSafeField(val, label, pattern = DELIMITER_RE) {
    const str = String(val ?? '');
    if (pattern.test(str)) {
        throw new Error(`Invalid characters in TradeLayer field "${label}"`);
    }
    return str;
}

function assertNonNegInt36(val, label) {
    const bn = new BigNumber(val);
    if (!bn.isFinite() || bn.isNegative() || !bn.isInteger()) {
        throw new RangeError(`Field "${label}" must be a non-negative integer`);
    }
    return bn.toString(36);
}

function assertNonNegFinite36(val, label) {
    const bn = new BigNumber(val);
    if (!bn.isFinite() || bn.isNegative()) {
        throw new RangeError(`Field "${label}" must be a finite non-negative number`);
    }
    return bn.toString(36);
}

function scaleAmountBase36(val, label) {
    const bn = new BigNumber(val);
    if (!bn.isFinite() || bn.isNegative()) {
        throw new RangeError(`Amount "${label}" must be a finite non-negative number`);
    }
    return bn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).toString(36);
}

function scaleAmountDecimalInt(val, label) {
    const bn = new BigNumber(val);
    if (!bn.isFinite() || bn.isNegative()) {
        throw new RangeError(`Amount "${label}" must be a finite non-negative number`);
    }
    return bn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).toFixed(0);
}

const Encode = {
    // Encode Simple Token Issue Transaction
    encodeActivateTradeLayer(params) {
        const payload = [
            assertNonNegInt36(params.txTypeToActivate, 'txTypeToActivate'),
            assertSafeField(params.codeHash, 'codeHash'),
            assertSafeField(params.wasmHash, 'wasmHash')
        ];
        const txNumber = 0;  // Example starting tx type number
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Encode Token Issue Transaction
    encodeTokenIssue(params) {
        const whitelists = Array.isArray(params.whitelists) ? params.whitelists : [];
        const payload = [
            assertNonNegFinite36(params.initialAmount, 'initialAmount'),
            assertSafeField(params.ticker, 'ticker'),
            whitelists.map(val => assertNonNegInt36(val, 'whitelist')).join(','),
            params.managed ? '1' : '0',
            assertSafeField(params.backupAddress, 'backupAddress'),
            params.nft ? '1' : '0'
        ];
        const txNumber = 1;
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Encode Send Transaction
    encodeSend(params){
        const { sendAll, address, propertyId, amount } = params;

        if (sendAll) {
            return `1;${assertSafeField(address, 'address')}`;
        }

        // Function to encode amounts using bimodal encoding
        const encodeAmount = (amt) => {
            const bn = new BigNumber(amt);
            if (!bn.isFinite() || bn.isNegative()) {
                throw new RangeError(`Invalid send amount: ${amt}`);
            }
            if (bn.isInteger()) {
                return bn.toString(36);  // Normal base36 encoding
            }
            return bn.times(1e8).integerValue(BigNumber.ROUND_FLOOR).toString(36) + '~';  // Base36 with `~` flag
        };

        if (Array.isArray(propertyId) && Array.isArray(amount)) {
            if (propertyId.length !== amount.length) {
                throw new Error('propertyId and amount arrays must have the same length');
            }
            const payload = [
                '0',
                '',
                propertyId.map(id => assertNonNegInt36(id, 'propertyId')).join(','),
                amount.map(encodeAmount).join(',')
            ];
            return payload.join(';');
        } else {
            const amountValue = Array.isArray(amount) ? amount[0] : amount;
            const payload = [
                '0',
                assertSafeField(address, 'address'),
                assertNonNegInt36(propertyId, 'propertyId'),
                encodeAmount(amountValue)
            ];
            const txNumber = 2;
            const txNumber36 = txNumber.toString(36);
            return `tl${txNumber36}${payload.join(';')}`;
        }
    },

    // Helper function to encode property ID
    encodePropertyId(propertyId) {
        if (typeof propertyId === 'string' && propertyId.startsWith('s-')) {
            const parts = propertyId.split('-');
            if (parts.length !== 3) {
                throw new Error(`Invalid synthetic propertyId: ${propertyId}`);
            }
            const encodedCollateralId = assertNonNegInt36(parts[1], 'collateralId');
            const encodedContractId = assertNonNegInt36(parts[2], 'contractId');
            return `s-${encodedCollateralId}-${encodedContractId}`;
        } else {
            return assertNonNegInt36(propertyId, 'propertyId');
        }
    },

    // Encode Trade Token for UTXO Transaction
    encodeTradeTokenForUTXO(params) {
        const amount = scaleAmountBase36(params.amountOffered, 'amountOffered');
        const payload = [
            assertNonNegInt36(params.propertyId, 'propertyId'),
            amount,
            assertSafeField(params.columnA, 'columnA'),
            assertNonNegFinite36(params.satsExpected, 'satsExpected'),
            assertSafeField(params.tokenOutput, 'tokenOutput'),
            assertSafeField(params.payToAddress, 'payToAddress')
        ].join(',');
        const txNumber = 3;
        return marker + txNumber.toString(36) + payload;
    },

    // Encode Commit Token Transaction
    encodeCommit(params) {
        const amount = scaleAmountBase36(params.amount, 'amount');
        const safeAddr = assertSafeField(params.channelAddress, 'channelAddress');
        const channelAddress = safeAddr.length > 42 ? `ref:${assertNonNegInt36(params.ref || 0, 'ref')}` : safeAddr;
        const payload = [
            assertNonNegInt36(params.propertyId, 'propertyId'),
            amount,
            channelAddress
        ].join(',');
        const txNumber = 4;
        return marker + txNumber.toString(36) + payload;
    },

    // Encode On-chain Token for Token Transaction
    encodeOnChainTokenForToken(params) {
        const amountOffered = scaleAmountBase36(params.amountOffered, 'amountOffered');
        const amountExpected = scaleAmountBase36(params.amountExpected, 'amountExpected');
        const payload = [
            assertNonNegInt36(params.propertyIdOffered, 'propertyIdOffered'),
            assertNonNegInt36(params.propertyIdDesired, 'propertyIdDesired'),
            amountOffered,
            amountExpected,
            params.stop ? '1' : '0',
            params.post ? '1' : '0'
        ].join(',');
        const txNumber = 5;
        return marker + txNumber.toString(36) + payload;
    },

    // Encode Cancel Order Transaction
    encodeCancelOrder(params) {
        let encodedTx = params.isContract ? `1` : `0`;

        if (params.isContract) {
            encodedTx += `,${assertNonNegInt36(params.contractId, 'contractId')},${params.cancelAll ? 1 : 0}`;
        } else {
            encodedTx += `,${assertNonNegInt36(params.offeredPropertyId, 'offeredPropertyId')},${assertNonNegInt36(params.desiredPropertyId, 'desiredPropertyId')},${params.cancelAll ? 1 : 0}`;
        }

        if (params.cancelParams && params.cancelParams.price !== undefined) {
            const priceBn = new BigNumber(params.cancelParams.price);
            if (!priceBn.isFinite() || priceBn.isNegative()) {
                throw new RangeError('Invalid cancel price');
            }
            const priceEncoded = params.isContract ? priceBn.toString(36) : priceBn.times(8).toString(36);
            encodedTx += `,${priceEncoded},${assertNonNegInt36(params.cancelParams.side, 'side')}`;
        }

        if (params.cancelParams && params.cancelParams.txid) {
            encodedTx += `,${assertSafeField(params.cancelParams.txid, 'txid')}`;
        }

        const txNumber = 6;
        return marker + txNumber.toString(36) + encodedTx;
    },

    encodeCreateWhitelist: (params) => {
        const payload = [
            assertSafeField(params.backupAddress, 'backupAddress'),
            assertSafeField(params.name, 'name'),
            assertSafeField(params.url, 'url'),
            assertSafeField(params.description, 'description')
        ];
        const txNumber = 7;  // Transaction type 7
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 8: Encode Update Whitelist Admin Transaction
    encodeUpdateAdmin: (params) => {
        const payload = [
            assertSafeField(params.newAddress, 'newAddress'),
            params.whitelist ? '1' : '0',
            params.oracle ? '1' : '0',
            params.token ? '1' : '0',
            assertNonNegInt36(params.id, 'id'),
            params.updateBackup ? '1' : '0'
        ];
        const txNumber = 8;  // Transaction type 8
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 9: Encode Issue Attestation Transaction
    encodeIssueOrRevokeAttestation: (params) => {
        const payload = [
            assertSafeField(params.revoke, 'revoke'),
            assertSafeField(params.id, 'id'),
            assertSafeField(params.targetAddress, 'targetAddress'),
            assertSafeField(params.metaData, 'metaData')
        ];
        const txNumber = 9;  // Transaction type 9
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 10: Encode AMM Pool Transaction
    encodeAMMPool: (params) => {
        const payload = [
            assertSafeField(params.isRedeem, 'isRedeem'),
            assertSafeField(params.isContract, 'isContract'),
            assertSafeField(params.id, 'id'),
            assertSafeField(params.amount, 'amount'),
            assertSafeField(params.id2, 'id2'),
            assertSafeField(params.amount2, 'amount2'),
        ];
        const txNumber = 10;  // Transaction type 10
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 11: Encode Create Oracle Transaction
    encodeCreateOracle: (params) => {
        const whitelists = Array.isArray(params.whitelists) ? params.whitelists : [];
        const payload = [
            assertSafeField(params.ticker, 'ticker'),
            assertSafeField(params.url, 'url'),
            assertSafeField(params.backupAddress, 'backupAddress'),
            whitelists.map(whitelist => assertNonNegInt36(whitelist, 'whitelist')).join(','),
            assertNonNegInt36(params.lag, 'lag')
        ];
        const txNumber = 11;  // Transaction type 11
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 12: Encode Grant Managed Token Transaction
    encodeGrantManagedToken: (params) => {
        const amountGranted = scaleAmountBase36(params.amountGranted, 'amountGranted');
        const payload = [
            assertNonNegInt36(params.propertyid, 'propertyid'),
            amountGranted,
            assertSafeField(params.addressToGrantTo, 'addressToGrantTo')
        ];
        const txNumber = 12;  // Transaction type 12
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 13: Encode Redeem Managed Token Transaction
    encodeRedeemManagedToken: (params) => {
        const amountGranted = scaleAmountBase36(params.amountGranted, 'amountGranted');
        const payload = [
            assertNonNegInt36(params.propertyid, 'propertyid'),
            amountGranted,
            assertSafeField(params.addressToGrantTo, 'addressToGrantTo')
        ];
        const txNumber = 13;  // Transaction type 13
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 14: Encode Publish Oracle Data Transaction
    encodePublishOracleData: (params) => {
        const payload = [
            assertNonNegInt36(params.oracleid, 'oracleid'),
            assertNonNegFinite36(params.price, 'price')
        ];
        if (params.high !== undefined) {
            payload.push(assertNonNegFinite36(params.high, 'high'));
        }
        if (params.low !== undefined) {
            payload.push(assertNonNegFinite36(params.low, 'low'));
        }
        if (params.close !== undefined) {
            payload.push(assertNonNegFinite36(params.close, 'close'));
        }
        const txNumber = 14;  // Transaction type 14
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 15: Encode Close Oracle Transaction
    encodeCloseOracle: (id) => {
        const txNumber = 15;  // Transaction type 15
        return marker + txNumber.toString(36) + assertNonNegInt36(id, 'oracleId'); // No other parameters
    },

    // Transaction type 16: Encode Create Future Contract Series Transaction
    encodeCreateFutureContractSeries: (params) => {
        const onChainData = Array.isArray(params.onChainData) ? params.onChainData : [];
        const payload = [
            params.native ? '1' : '0',
            assertNonNegInt36(params.underlyingOracleId, 'underlyingOracleId'),
            onChainData.map(data => `${assertNonNegInt36(data[0], 'onChainData[0]')}:${assertNonNegInt36(data[1], 'onChainData[1]')}`).join(';'),
            assertNonNegInt36(params.notionalPropertyId, 'notionalPropertyId'),
            assertNonNegFinite36(params.notionalValue, 'notionalValue'),
            assertNonNegInt36(params.collateralPropertyId, 'collateralPropertyId'),
            assertSafeField(params.leverage, 'leverage'),
            params.expiryPeriod !== undefined ? assertNonNegInt36(params.expiryPeriod, 'expiryPeriod') : '0',
            assertNonNegInt36(params.series, 'series'),
            params.inverse ? '1' : '0',
            params.fee !== undefined ? (params.fee ? '1' : '0') : '0'
        ];
        const txNumber = 16;  // Transaction type 16
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 17: Encode Exercise Derivative Transaction
    encodeExerciseDerivative: (params) => {
        const payload = [
            assertNonNegInt36(params.derivativeContractId, 'derivativeContractId'),
            assertNonNegFinite36(params.amount, 'amount'),
        ];
        const txNumber = 17;  // Transaction type 17
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 18: Encode Trade Contract On-chain Transaction
    encodeTradeContractOnchain: (params) => {
        const payload = [
            assertNonNegInt36(params.contractId, 'contractId'),
            assertNonNegFinite36(params.price, 'price'),
            assertNonNegFinite36(params.amount, 'amount'),
            params.sell ? '1' : '0',
            params.insurance ? '1' : '0',
            params.reduce ? '1' : '0',
            params.post ? '1' : '0',
            params.stop ? '1' : '0'
        ];
        const txNumber = 18;  // Transaction type 18
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 19: Encode Trade Contract in Channel Transaction
    encodeTradeContractChannel: (params) => {
        const payload = [
            assertNonNegInt36(params.contractId, 'contractId'),
            assertNonNegFinite36(params.price, 'price'),
            assertNonNegFinite36(params.amount, 'amount'),
            params.columnAIsSeller ? '1' : '0',
            assertNonNegInt36(params.expiryBlock, 'expiryBlock'),
            params.insurance ? '1' : '0',
        ];
        const txNumber = 19;  // Transaction type 19
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 20: Encode Trade Tokens in Channel Transaction
    encodeTradeTokensChannel: (params) => {
        const amountOffered = scaleAmountBase36(params.amountOffered1, 'amountOffered1');
        const amountDesired = scaleAmountBase36(params.amountDesired2, 'amountDesired2');
        const payload = [
            assertNonNegInt36(params.propertyId1, 'propertyId1'),
            assertNonNegInt36(params.propertyId2, 'propertyId2'),
            amountOffered,
            amountDesired,
            params.columnAIsOfferer ? '1' : '0',
            assertNonNegInt36(params.expiryBlock, 'expiryBlock'),
        ];
        const txNumber = 20;  // Transaction type 20
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 21: Encode Withdrawal Transaction
    encodeWithdrawal: (params) => {
        const amounts = scaleAmountDecimalInt(params.amountOffered, 'amountOffered');
        const withdrawAll = assertSafeField(params.withdrawAll, 'withdrawAll');
        const propertyIds = assertNonNegInt36(params.propertyId, 'propertyId');
        const column = assertSafeField(params.column, 'column'); // 0 is A, 1 is B
        const channelAddress = assertSafeField(params.channelAddress, 'channelAddress');
        const payload = [withdrawAll, propertyIds, amounts, column, channelAddress];
        const txNumber = 21;  // Transaction type 21
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 22: Encode Transfer Transaction
    encodeTransfer: (params) => {
        const propertyId = assertNonNegInt36(params.propertyId, 'propertyId');
        const amounts = scaleAmountBase36(params.amount, 'amount');
        const isColumnA = params.isColumnA ? 1 : 0;
        const safeDest = assertSafeField(params.destinationAddr, 'destinationAddr');
        const destinationAddr = safeDest.length > 42 ? `ref:${assertNonNegInt36(params.ref || 0, 'ref')}` : safeDest; // Handle long multisig addresses
        const payload = [propertyId, amounts, isColumnA, destinationAddr];
        const txNumber = 22;  // Transaction type 22
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 23: Encode Settle Channel PNL Transaction
    encodeSettleChannelPNL: (params) => {
        const payload = [
            assertSafeField(params.txidNeutralized, 'txidNeutralized'),
            assertNonNegInt36(params.contractId, 'contractId'),
            assertNonNegFinite36(params.amountCancelled, 'amountCancelled'),
            assertNonNegInt36(params.propertyId, 'propertyId'),
            assertNonNegFinite36(params.amountSettled, 'amountSettled'),
            params.close ? '1' : '0',
            params.propertyId2 ? assertNonNegInt36(params.propertyId2, 'propertyId2') : '0',
            params.amountDelivered ? assertNonNegFinite36(params.amountDelivered, 'amountDelivered') : '0',
        ];
        const txNumber = 23;  // Transaction type 23
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 24: Encode Mint Synthetic Transaction
    encodeMintSynthetic: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdUsed, 'propertyIdUsed'),
            assertNonNegInt36(params.contractIdUsed, 'contractIdUsed'),
            assertNonNegFinite36(params.amount, 'amount'),
        ];
        const txNumber = 24;  // Transaction type 24
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 25: Encode Redeem Synthetic Transaction
    encodeRedeemSynthetic: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdUsed, 'propertyIdUsed'),
            assertNonNegInt36(params.contractIdUsed, 'contractIdUsed'),
            assertNonNegFinite36(params.amount, 'amount'),
        ];
        const txNumber = 25;  // Transaction type 25
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 26: Encode Pay to Tokens Transaction
    encodePayToTokens: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdTarget, 'propertyIdTarget'),
            assertNonNegInt36(params.propertyIdUsed, 'propertyIdUsed'),
            assertNonNegFinite36(params.amount, 'amount'),
        ];
        const txNumber = 26;  // Transaction type 26
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 27: Encode Create Option Chain Transaction
    encodeCreateOptionChain: (params) => {
        const payload = [
            assertNonNegInt36(params.contractSeriesId, 'contractSeriesId'),
            assertNonNegFinite36(params.strikePercentInterval, 'strikePercentInterval'),
            params.europeanStyle ? '1' : '0',
        ];
        const txNumber = 27;  // Transaction type 27
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 28: Encode Trade Bai Urbun Transaction
    encodeTradeBaiUrbun: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdDownPayment, 'propertyIdDownPayment'),
            assertNonNegInt36(params.propertyIdToBeSold, 'propertyIdToBeSold'),
            assertNonNegFinite36(params.price, 'price'),
            assertNonNegFinite36(params.amount, 'amount'),
            assertNonNegInt36(params.expiryBlock, 'expiryBlock'),
            assertNonNegInt36(params.tradeExpiryBlock, 'tradeExpiryBlock'),
        ];
        const txNumber = 28;  // Transaction type 28
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 29: Encode Trade Murabaha Transaction
    encodeTradeMurabaha: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdDownPayment, 'propertyIdDownPayment'),
            assertNonNegFinite36(params.downPaymentPercent, 'downPaymentPercent'),
            assertNonNegInt36(params.propertyIdToBeSold, 'propertyIdToBeSold'),
            assertNonNegFinite36(params.price, 'price'),
            assertNonNegFinite36(params.amount, 'amount'),
            assertNonNegInt36(params.expiryBlock, 'expiryBlock'),
            assertNonNegInt36(params.installmentInterval, 'installmentInterval'),
            assertNonNegInt36(params.tradeExpiryBlock, 'tradeExpiryBlock'),
        ];
        const txNumber = 29;  // Transaction type 29
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 30: Encode Issue Invoice Transaction
    encodeIssueInvoice: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyIdToReceivePayment, 'propertyIdToReceivePayment'),
            assertNonNegFinite36(params.amount, 'amount'),
            assertNonNegInt36(params.dueDateBlock, 'dueDateBlock'),
            params.optionalPropertyIdCollateral ? assertNonNegInt36(params.optionalPropertyIdCollateral, 'optionalPropertyIdCollateral') : '0',
            params.receivesPayToToken ? '1' : '0',
        ];
        const txNumber = 30;  // Transaction type 30
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 31: Encode Batch Move Zk Rollup Transaction
    encodeBatchMoveZkRollup: (params) => {
        const payments = Array.isArray(params.payments) ? params.payments : [];
        const paymentsPayload = payments.map(payment => {
            const paymentDetails = [
                assertSafeField(payment.fromAddress, 'fromAddress', /[,;:|/\r\n\0]/),
                payment.propertyIds.map(id => assertNonNegInt36(id, 'propertyId')).join(':'),
                payment.amounts.map(amt => assertNonNegFinite36(amt, 'amount')).join(':'),
                assertSafeField(payment.toAddress, 'toAddress', /[,;:|/\r\n\0]/),
                payment.sentPropertyIds.map(id => assertNonNegInt36(id, 'sentPropertyId')).join(':'),
                payment.sentAmounts.map(amt => assertNonNegFinite36(amt, 'sentAmount')).join(':'),
            ];
            return paymentDetails.join(',');
        }).join(';');
        const miscLogicStr = assertSafeField(JSON.stringify(params.miscLogic ?? null), 'miscLogic', /[|\r\n\0]/);
        const miscDataStr = assertSafeField(JSON.stringify(params.miscData ?? null), 'miscData', /[|\r\n\0]/);
        const payload = [
            assertSafeField(params.proof, 'proof', /[|\r\n\0]/),
            paymentsPayload,
            miscLogicStr,
            miscDataStr,
        ];
        const txNumber = 31;  // Transaction type 31
        return marker + txNumber.toString(36) + payload.join('|');
    },

    // Transaction type 32: Encode Publish New Transaction Type
    encodePublishNewTx: (params) => {
        const txNumber = 32;  // Transaction type 32
        return marker + txNumber.toString(36) + assertSafeField(params.ordinalRevealJSON, 'ordinalRevealJSON', /[\r\n\0]/);
    },

    // Transaction type 33: Encode Create Derivative of LRC20 or RGB
    encodeColoredCoin: (params) => {
        const payload = [
            assertNonNegInt36(params.lrc20TokenSeriesId1, 'lrc20TokenSeriesId1'),
            assertNonNegInt36(params.lrc20TokenSeriesId2, 'lrc20TokenSeriesId2'),
            params.rgb ? '1' : '0',
        ];
        const txNumber = 33;  // Transaction type 33
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 34: Encode Register OP_CTV Covenant
    encodeRegisterOPCTVCovenant: (params) => {
        const payload = [
            assertSafeField(params.redeem, 'redeem'),
            assertSafeField(params.txid, 'txid'),
            params.associatedPropertyId1 ? assertNonNegInt36(params.associatedPropertyId1, 'associatedPropertyId1') : '0',
            params.associatedPropertyId2 ? assertNonNegInt36(params.associatedPropertyId2, 'associatedPropertyId2') : '0',
            assertNonNegInt36(params.covenantType, 'covenantType'),
        ];
        const txNumber = 34;  // Transaction type 34
        return marker + txNumber.toString(36) + payload.join(',');
    },

    // Transaction type 35: Encode Cross TL Chain Bridging Transaction
    encodeCrossLayerBridge: (params) => {
        const payload = [
            assertNonNegInt36(params.propertyId, 'propertyId'),
            assertNonNegFinite36(params.amount, 'amount'),
            assertSafeField(params.destinationAddr, 'destinationAddr')
        ];
        const txNumber = 35;  // Transaction type 35
        return marker + txNumber.toString(36) + payload.join(',');
    }

}

module.exports = Encode;