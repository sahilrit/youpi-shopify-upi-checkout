import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  LAB_APPS,
  PARAM_SETS,
  appendParams,
  queryOf,
  buildPaytmTransferUri,
  buildPhonePeP2pUri,
  decodePhonePeP2pUri,
  buildIntentLabMatrix,
  parseLabInput
} from '../links.js';

const INPUT = { payeeVpa: 'shop@okicici', payeeName: 'ThinkLayers', amountPaise: 100n, transactionRef: 'LAB-1' };

describe('Intent Lab link builders', () => {
  test('appendParams appends after existing keys and refuses overrides', () => {
    const uri = appendParams('upi://pay?pa=a%40b&am=1.00', { mode: '04', purpose: '00' });
    assert.equal(uri, 'upi://pay?pa=a%40b&am=1.00&mode=04&purpose=00');
    assert.throws(() => appendParams('upi://pay?pa=a%40b', { pa: 'x' }), /override/);
    assert.throws(() => appendParams('upi://pay?pa=a%40b', { 'bad key': '1' }), /Invalid extra param key/);
    assert.throws(() => appendParams('upi://pay?pa=a%40b', { mode: 'a b' }), /Invalid extra param value/);
    assert.equal(queryOf('tez://upi/pay?x=1'), 'x=1');
  });

  test('Paytm transfer link carries the documented params', () => {
    const uri = buildPaytmTransferUri({ ...INPUT, transactionNote: 'LAB-1' });
    assert.ok(uri.startsWith('paytmmp://cash_wallet?'));
    const p = new URLSearchParams(queryOf(uri));
    assert.deepEqual([...p.keys()], ['pa', 'pn', 'cu', 'tn', 'am', 'featuretype']);
    assert.equal(p.get('pa'), 'shop@okicici');
    assert.equal(p.get('am'), '1.00');
    assert.equal(p.get('cu'), 'INR');
    assert.equal(p.get('featuretype'), 'money_transfer');
    assert.throws(() => buildPaytmTransferUri({ ...INPUT, payeeVpa: 'nope' }), /Invalid payee VPA/);
  });

  test('PhonePe P2P link encodes the checkout payload in base64', () => {
    const uri = buildPhonePeP2pUri({ ...INPUT, transactionNote: 'LAB-1' });
    assert.ok(uri.startsWith('phonepe://native?data='));
    assert.ok(uri.endsWith('&id=p2ppayment'));
    const payload = decodePhonePeP2pUri(uri);
    assert.deepEqual(payload, {
      p2pPaymentCheckoutParams: {
        checkoutType: 'COLLECT',
        initialAmount: 100,
        note: { type: 'text', message: 'LAB-1' },
        supportedInstruments: -1
      },
      contact: { type: 'EXTERNAL_MERCHANT', name: 'ThinkLayers', vpa: 'shop@okicici' }
    });
  });

  test('no-amount sets drop am (and tn) everywhere, including intents and transfer links', () => {
    const m = buildIntentLabMatrix(INPUT);
    const noAmount = m.sets.find((s) => s.id === 'noamount');
    assert.deepEqual([...new URL(noAmount.genericUri).searchParams.keys()], ['pa', 'pn', 'tn']);
    for (const row of noAmount.rows) {
      const q = new URLSearchParams(queryOf(row.uri.split('#')[0]));
      assert.equal(q.get('am'), null, row.id);
      assert.equal(q.get('pa'), 'shop@okicici', row.id);
    }
    assert.match(noAmount.rows.find((r) => r.id === 'noamount:phonepe:intent').uri, /^intent:\/\/pay\?pa=shop%40okicici&pn=ThinkLayers&tn=LAB-1#Intent;scheme=upi;package=com\.phonepe\.app;end$/);
    const payeeOnly = m.sets.find((s) => s.id === 'payee-only');
    assert.deepEqual([...new URL(payeeOnly.genericUri).searchParams.keys()], ['pa', 'pn']);
    const paytm = m.p2pStyle.find((r) => r.id === 'paytm-transfer-noamount');
    assert.deepEqual([...new URLSearchParams(queryOf(paytm.uri)).keys()], ['pa', 'pn', 'cu', 'tn', 'featuretype']);
    const phonepe = decodePhonePeP2pUri(m.p2pStyle.find((r) => r.id === 'phonepe-p2p-noamount').uri);
    assert.equal('initialAmount' in phonepe.p2pPaymentCheckoutParams, false);
    assert.equal(phonepe.contact.vpa, 'shop@okicici');
  });

  test('matrix without a merchant code has only the P2P sets and every app form', () => {
    const m = buildIntentLabMatrix(INPUT);
    assert.deepEqual(m.sets.map((s) => s.id), ['p2p', 'noamount', 'payee-only']);
    const set = m.sets[0];
    const generic = new URL(set.genericUri);
    assert.equal(generic.protocol, 'upi:');
    assert.deepEqual([...generic.searchParams.keys()], ['pa', 'pn', 'am', 'tn']);
    assert.equal(generic.searchParams.get('am'), '1.00');
    // generic + (ios, android, intent) per app
    assert.equal(set.rows.length, 1 + LAB_APPS.length * 3);
    const gpayIntent = set.rows.find((r) => r.id === 'p2p:google-pay:intent');
    assert.match(gpayIntent.uri, /^intent:\/\/pay\?pa=shop%40okicici&pn=ThinkLayers&am=1\.00&tn=LAB-1#Intent;scheme=upi;package=com\.google\.android\.apps\.nbu\.paisa\.user;end$/);
    assert.equal(set.rows.find((r) => r.id === 'p2p:google-pay:ios').uri, 'gpay://upi/pay?' + queryOf(set.genericUri));
    assert.equal(set.rows.find((r) => r.id === 'p2p:google-pay:android').uri, 'tez://upi/pay?' + queryOf(set.genericUri));
    assert.equal(set.rows.find((r) => r.id === 'p2p:cred:ios').uri, 'credpay://upi/pay?' + queryOf(set.genericUri));
    // every uri parses and shares the same payee + amount
    for (const row of set.rows) {
      const q = new URLSearchParams(queryOf(row.uri.split('#')[0]));
      assert.equal(q.get('pa'), 'shop@okicici', row.id);
      assert.equal(q.get('am'), '1.00', row.id);
    }
    assert.deepEqual(m.p2pStyle.map((r) => r.id), ['paytm-transfer', 'phonepe-p2p', 'paytm-transfer-noamount', 'phonepe-p2p-noamount']);
    assert.ok(m.scanner.length >= 15);
    assert.ok(m.scanner.every((r) => r.kind === 'scanner' && /^[a-z]+:\/\//.test(r.uri)), 'scanner rows have schemes');
    const airtel = m.scanner.find((r) => r.id === 'scan:airtel-qrstring');
    const qrString = Buffer.from(decodeURIComponent(new URLSearchParams(airtel.uri.split('?')[1]).get('qrString')), 'base64').toString('utf8');
    assert.equal(qrString, set.genericUri);
    assert.equal(m.gpayPaymentRequest.methodName, 'https://tez.google.com/pay');
    assert.equal(m.gpayPaymentRequest.data.pa, 'shop@okicici');
    assert.equal(m.gpayPaymentRequest.data.mc, undefined);
    assert.equal(m.gpayPaymentRequest.total.amount.value, '1.00');
  });

  test('matrix with a merchant code adds merchant sets with mc/tr/cu and extras appended last', () => {
    const m = buildIntentLabMatrix({ ...INPUT, merchantCode: '5399' });
    assert.deepEqual(m.sets.map((s) => s.id), PARAM_SETS.map((s) => s.id));
    const merchant = new URL(m.sets.find((s) => s.id === 'merchant').genericUri);
    assert.deepEqual([...merchant.searchParams.keys()], ['pa', 'pn', 'am', 'tn', 'mc', 'tr', 'cu']);
    const mode04 = new URL(m.sets.find((s) => s.id === 'merchant-mode04').genericUri);
    assert.deepEqual([...mode04.searchParams.keys()], ['pa', 'pn', 'am', 'tn', 'mc', 'tr', 'cu', 'mode', 'purpose']);
    const intent = m.sets.find((s) => s.id === 'merchant-mode04').rows.find((r) => r.id === 'merchant-mode04:paytm:intent').uri;
    assert.ok(intent.includes('&mode=04&purpose=00#Intent;scheme=upi;package=net.one97.paytm;end'), intent);
    assert.equal(m.gpayPaymentRequest.data.mc, '5399');
    assert.throws(() => buildIntentLabMatrix({ ...INPUT, merchantCode: '12' }), /4 digits/);
  });

  test('parseLabInput validates and applies defaults', () => {
    const q = new URLSearchParams('vpa=a%40b&amount=12.5&tr=LAB%20X%2F1');
    const i = parseLabInput(q, { name: 'Store' });
    assert.equal(i.payeeVpa, 'a@b');
    assert.equal(i.payeeName, 'Store');
    assert.equal(i.amountPaise, 1250n);
    assert.equal(i.transactionRef, 'LABX1');
    assert.throws(() => parseLabInput(new URLSearchParams('vpa=a%40b&amount=1e3')), /Amount/);
    assert.ok(/^LAB[A-Z0-9]+$/.test(parseLabInput(new URLSearchParams('vpa=a%40b')).transactionRef));
  });
});
