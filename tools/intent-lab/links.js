/**
 * Intent Lab link matrix.
 *
 * Pure builders for every UPI app-launch form worth testing from a phone browser, so the
 * same input (payee, amount, reference) yields one tappable link per app × scheme × param set.
 * Nothing here touches the gateway; this is a standalone diagnostic that lives outside the apps.
 */
import { buildUpiUri, buildUpiIntentUri, isValidVpa, toPaise, findUpiProviderById } from '@youpi/common';

/** Apps under test with their iOS / Android URL-scheme prefixes (the query is shared with upi://pay). */
export const LAB_APPS = [
  { id: 'google-pay', label: 'Google Pay', ios: 'gpay://upi/pay?', android: 'tez://upi/pay?' },
  { id: 'phonepe', label: 'PhonePe', ios: 'phonepe://pay?', android: 'phonepe://pay?' },
  { id: 'paytm', label: 'Paytm', ios: 'paytmmp://pay?', android: 'paytmmp://pay?' },
  { id: 'cred', label: 'CRED', ios: 'credpay://upi/pay?', android: 'credpay://upi/pay?' }
];

/** Parameter sets. Merchant sets are only produced when a merchant category code is supplied. */
export const PARAM_SETS = [
  { id: 'p2p', label: 'Plain person-to-person (pa, pn, am, tn)', merchant: false, extra: null },
  { id: 'noamount', label: 'NO amount — payee + note only (pa, pn, tn); customer types the amount', merchant: false, extra: null, omitAmount: true },
  { id: 'payee-only', label: 'NO amount, NO note — payee only (pa, pn)', merchant: false, extra: null, omitAmount: true, omitNote: true },
  { id: 'merchant', label: 'Merchant QR fields (+ mc, tr, cu)', merchant: true, extra: null },
  { id: 'merchant-mode04', label: 'Merchant + mode=04 & purpose=00', merchant: true, extra: { mode: '04', purpose: '00' } },
  { id: 'merchant-orgid', label: 'Merchant + orgid=000000', merchant: true, extra: { orgid: '000000' } }
];

const EXTRA_KEY = /^[a-z][a-z0-9]{0,15}$/;
const EXTRA_VALUE = /^[A-Za-z0-9._-]{1,64}$/;

/** Appends validated extra query params after the existing ones; existing keys are never overridden. */
export function appendParams(uri, extra) {
  if (!extra || typeof extra !== 'object') return uri;
  const qIdx = uri.indexOf('?');
  const base = qIdx === -1 ? uri : uri.slice(0, qIdx);
  const params = new URLSearchParams(qIdx === -1 ? '' : uri.slice(qIdx + 1));
  for (const [key, value] of Object.entries(extra)) {
    if (!EXTRA_KEY.test(key)) throw new Error(`Invalid extra param key: ${key}`);
    if (!EXTRA_VALUE.test(String(value))) throw new Error(`Invalid extra param value for ${key}`);
    if (params.has(key)) throw new Error(`Extra param would override ${key}`);
    params.append(key, String(value));
  }
  return `${base}?${params.toString()}`;
}

/** Returns the query part (after '?') of a URI. */
export function queryOf(uri) {
  const qIdx = uri.indexOf('?');
  return qIdx === -1 ? '' : uri.slice(qIdx + 1);
}

/**
 * Paytm's in-app "send money" deep link. Unlike upi://pay this prefills Paytm's own transfer
 * screen, so it is a candidate for personal (P2P) payee IDs that intents are not allowed to target.
 */
export function buildPaytmTransferUri({ payeeVpa, payeeName, amountPaise, transactionNote }) {
  assertVpa(payeeVpa);
  const params = new URLSearchParams();
  params.set('pa', payeeVpa.trim());
  params.set('pn', String(payeeName || '').trim());
  params.set('cu', 'INR');
  if (transactionNote) params.set('tn', String(transactionNote).trim());
  if (amountPaise !== null && amountPaise !== undefined) params.set('am', toRupees(amountPaise));
  params.set('featuretype', 'money_transfer');
  return `paytmmp://cash_wallet?${params.toString()}`;
}

/** The JSON payload PhonePe's p2ppayment deep link carries (exported so tests can decode and compare). */
export function phonePeP2pPayload({ payeeVpa, payeeName, amountPaise, transactionNote }) {
  const checkout = {
    checkoutType: 'COLLECT',
    note: { type: 'text', message: String(transactionNote || '').trim() },
    supportedInstruments: -1
  };
  if (amountPaise !== null && amountPaise !== undefined) checkout.initialAmount = Number(amountPaise);
  return {
    p2pPaymentCheckoutParams: checkout,
    contact: { type: 'EXTERNAL_MERCHANT', name: String(payeeName || '').trim(), vpa: payeeVpa.trim() }
  };
}

/** PhonePe's undocumented P2P checkout deep link: phonepe://native?data=<base64 JSON>&id=p2ppayment */
export function buildPhonePeP2pUri(options) {
  assertVpa(options.payeeVpa);
  const json = JSON.stringify(phonePeP2pPayload(options));
  const data = Buffer.from(json, 'utf8').toString('base64').replace(/=+$/, '');
  return `phonepe://native?data=${encodeURIComponent(data)}&id=p2ppayment`;
}

/** Decodes the data param of a PhonePe P2P link back to its JSON object. */
export function decodePhonePeP2pUri(uri) {
  const data = new URLSearchParams(queryOf(uri)).get('data') || '';
  return JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
}

/**
 * Builds the full test matrix.
 * @param {{ payeeVpa: string, payeeName: string, amountPaise: bigint, transactionRef: string, merchantCode?: string, pageUrl?: string }} input
 */
export function buildIntentLabMatrix(input) {
  assertVpa(input.payeeVpa);
  const payeeName = String(input.payeeName || '').trim() || 'Merchant';
  const amountPaise = BigInt(input.amountPaise);
  if (amountPaise <= 0n) throw new Error('Amount must be positive');
  const transactionRef = String(input.transactionRef || `LAB-${Date.now()}`).trim();
  const merchantCode = String(input.merchantCode || '').trim();
  if (merchantCode && !/^\d{4}$/.test(merchantCode)) throw new Error('Merchant category code must be 4 digits');

  const base = { payeeVpa: input.payeeVpa.trim(), payeeName, amountPaise, transactionRef, currency: 'INR' };

  const sets = PARAM_SETS
    .filter((set) => !set.merchant || merchantCode)
    .map((set) => {
      const opts = set.merchant ? { ...base, merchantCode } : base;
      const genericUri = set.omitAmount
        ? buildNoAmountUri({ ...opts, omitNote: set.omitNote })
        : appendParams(buildUpiUri(opts), set.extra);
      const query = queryOf(genericUri);
      const rows = [
        { id: `${set.id}:generic`, app: 'any', appLabel: 'Any UPI app (system chooser)', kind: 'generic', platform: 'android', uri: genericUri }
      ];
      for (const app of LAB_APPS) {
        const provider = findUpiProviderById(app.id);
        rows.push({ id: `${set.id}:${app.id}:ios`, app: app.id, appLabel: app.label, kind: 'scheme', platform: 'ios', uri: app.ios + query });
        rows.push({ id: `${set.id}:${app.id}:android`, app: app.id, appLabel: app.label, kind: 'scheme', platform: 'android', uri: app.android + query });
        if (provider?.packageName) {
          const intentUri = (set.omitAmount
            ? `intent://pay?${query}`
            : appendParams(buildUpiIntentUri({ ...opts, packageName: provider.packageName }).split('#')[0], set.extra))
            + `#Intent;scheme=upi;package=${provider.packageName};end`;
          rows.push({ id: `${set.id}:${app.id}:intent`, app: app.id, appLabel: app.label, kind: 'intent', platform: 'android', uri: intentUri });
        }
      }
      return { id: set.id, label: set.label, genericUri, rows };
    });

  const p2pStyle = [
    { id: 'paytm-transfer', app: 'paytm', appLabel: 'Paytm', kind: 'p2p-transfer', platform: 'both', label: 'Paytm send-money link (cash_wallet, featuretype=money_transfer)', uri: buildPaytmTransferUri({ ...base, transactionNote: transactionRef }) },
    { id: 'phonepe-p2p', app: 'phonepe', appLabel: 'PhonePe', kind: 'p2p-transfer', platform: 'both', label: 'PhonePe P2P checkout link (native, id=p2ppayment)', uri: buildPhonePeP2pUri({ ...base, transactionNote: transactionRef }) },
    { id: 'paytm-transfer-noamount', app: 'paytm', appLabel: 'Paytm', kind: 'p2p-transfer', platform: 'both', label: 'Paytm send-money link WITHOUT amount', uri: buildPaytmTransferUri({ ...base, amountPaise: null, transactionNote: transactionRef }) },
    { id: 'phonepe-p2p-noamount', app: 'phonepe', appLabel: 'PhonePe', kind: 'p2p-transfer', platform: 'both', label: 'PhonePe P2P checkout link WITHOUT amount', uri: buildPhonePeP2pUri({ ...base, amountPaise: null, transactionNote: transactionRef }) }
  ];

  // Option 3: links that open an app's own QR scanner (or hand it the QR string as if scanned).
  // Only Airtel documents such a link; the others are plausible guesses — an unknown path inside a
  // registered scheme normally just opens the app, which the tester records as "opened, no scanner".
  const p2pGeneric = sets[0].genericUri;
  const b64 = (str) => Buffer.from(str, 'utf8').toString('base64');
  const scanner = [
    { id: 'scan:airtel-qrstring', app: 'airtel', appLabel: 'Airtel Thanks', platform: 'both', label: 'Airtel: documented scan-and-pay link carrying our QR string', uri: `myairtel://app/airtelpay?screenName=scan_pay&source=scan_device_native&journey=pay&qrString=${encodeURIComponent(b64(p2pGeneric))}` },
    { id: 'scan:gpay-upi-scan', app: 'google-pay', appLabel: 'Google Pay', platform: 'ios', label: 'Google Pay: gpay://upi/scan', uri: 'gpay://upi/scan' },
    { id: 'scan:gpay-scan', app: 'google-pay', appLabel: 'Google Pay', platform: 'ios', label: 'Google Pay: gpay://scan', uri: 'gpay://scan' },
    { id: 'scan:gpay-scanqr', app: 'google-pay', appLabel: 'Google Pay', platform: 'ios', label: 'Google Pay: gpay://upi/scanqr', uri: 'gpay://upi/scanqr' },
    { id: 'scan:gpay-qr-data', app: 'google-pay', appLabel: 'Google Pay', platform: 'ios', label: 'Google Pay: gpay://upi/scan?data=<QR string>', uri: `gpay://upi/scan?data=${encodeURIComponent(p2pGeneric)}` },
    { id: 'scan:tez-upi-scan', app: 'google-pay', appLabel: 'Google Pay', platform: 'android', label: 'Google Pay (Android): tez://upi/scan', uri: 'tez://upi/scan' },
    { id: 'scan:phonepe-scan', app: 'phonepe', appLabel: 'PhonePe', platform: 'both', label: 'PhonePe: phonepe://scan', uri: 'phonepe://scan' },
    { id: 'scan:phonepe-scanqr', app: 'phonepe', appLabel: 'PhonePe', platform: 'both', label: 'PhonePe: phonepe://scanqr', uri: 'phonepe://scanqr' },
    { id: 'scan:phonepe-native-scan', app: 'phonepe', appLabel: 'PhonePe', platform: 'both', label: 'PhonePe: phonepe://native?id=scanqr', uri: 'phonepe://native?id=scanqr' },
    { id: 'scan:phonepe-native-scan2', app: 'phonepe', appLabel: 'PhonePe', platform: 'both', label: 'PhonePe: phonepe://native?id=scan_and_pay', uri: 'phonepe://native?id=scan_and_pay' },
    { id: 'scan:phonepe-qr-data', app: 'phonepe', appLabel: 'PhonePe', platform: 'both', label: 'PhonePe: phonepe://scan?data=<QR string>', uri: `phonepe://scan?data=${encodeURIComponent(p2pGeneric)}` },
    { id: 'scan:paytm-scan', app: 'paytm', appLabel: 'Paytm', platform: 'both', label: 'Paytm: paytmmp://scan', uri: 'paytmmp://scan' },
    { id: 'scan:paytm-scanner', app: 'paytm', appLabel: 'Paytm', platform: 'both', label: 'Paytm: paytmmp://scanner', uri: 'paytmmp://scanner' },
    { id: 'scan:paytm-upi-scan', app: 'paytm', appLabel: 'Paytm', platform: 'both', label: 'Paytm: paytmmp://upi/scan', uri: 'paytmmp://upi/scan' },
    { id: 'scan:paytm-feature-scan', app: 'paytm', appLabel: 'Paytm', platform: 'both', label: 'Paytm: paytmmp://cash_wallet?featuretype=scan_qr', uri: 'paytmmp://cash_wallet?featuretype=scan_qr' },
    { id: 'scan:paytm-qr-data', app: 'paytm', appLabel: 'Paytm', platform: 'both', label: 'Paytm: paytmmp://scan?data=<QR string>', uri: `paytmmp://scan?data=${encodeURIComponent(p2pGeneric)}` },
    { id: 'scan:mobikwik-verifyvpa', app: 'mobikwik', appLabel: 'MobiKwik', platform: 'both', label: 'MobiKwik: documented transfer link (vpa + amount)', uri: `mobikwik://upi/verifyVpa?vpa=${encodeURIComponent(base.payeeVpa)}&amount=${encodeURIComponent(toRupees(amountPaise))}&note=${encodeURIComponent(transactionRef)}` }
  ].map((r) => ({ ...r, kind: 'scanner' }));

  const gpayPaymentRequest = {
    methodName: 'https://tez.google.com/pay',
    data: {
      pa: base.payeeVpa,
      pn: payeeName,
      tr: transactionRef,
      url: String(input.pageUrl || '').trim() || undefined,
      mc: merchantCode || undefined,
      tn: transactionRef
    },
    total: { label: 'Total', amount: { currency: 'INR', value: toRupees(amountPaise) } }
  };

  return { input: { ...base, amountPaise: amountPaise.toString(), merchantCode: merchantCode || null }, sets, p2pStyle, scanner, gpayPaymentRequest };
}

/** Parses the lab's query-string inputs into matrix input; throws on invalid values. */
export function parseLabInput(query, defaults = {}) {
  const get = (k) => (query.get(k) ?? '').toString().trim();
  const payeeVpa = get('vpa') || defaults.vpa || '';
  const payeeName = get('name') || defaults.name || 'Merchant';
  const amount = get('amount') || defaults.amount || '1.00';
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount)) throw new Error('Amount must look like 1.00');
  const amountPaise = toPaise(amount);
  const transactionRef = (get('tr') || `LAB${Date.now().toString(36).toUpperCase()}`).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 35);
  const merchantCode = get('mc');
  return { payeeVpa, payeeName, amountPaise, transactionRef, merchantCode };
}

/** upi://pay without an amount: the payer types it in the app. Optionally without a note too. */
export function buildNoAmountUri({ payeeVpa, payeeName, transactionRef, omitNote }) {
  assertVpa(payeeVpa);
  const params = new URLSearchParams();
  params.set('pa', payeeVpa.trim());
  params.set('pn', String(payeeName || '').trim());
  if (!omitNote && transactionRef) params.set('tn', String(transactionRef).trim());
  return `upi://pay?${params.toString()}`;
}

function assertVpa(vpa) {
  if (!isValidVpa(vpa)) throw new Error(`Invalid payee VPA: ${vpa}`);
}

function toRupees(amountPaise) {
  const p = BigInt(amountPaise);
  return `${p / 100n}.${String(p % 100n).padStart(2, '0')}`;
}
