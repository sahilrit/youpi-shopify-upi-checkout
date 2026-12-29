import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckoutServer, assetVersionOf } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(__dirname, '../../public/css/checkout.css');
const css = fs.readFileSync(cssPath, 'utf8');

// The phone layout bug: the page injects the Download QR / Copy UPI ID / CRED block into the QR
// card, which is a flex row on desktop. Without these rules the block became a narrow column
// squeezed next to a tiny QR on every phone.
describe('QR card layout on phones', () => {
  test('the QR card stacks vertically on narrow screens and when the page marks it stacked', () => {
    const phone = css.match(/@media \(max-width: 767px\) \{\s*\.ypg-qr-card-container \{([^}]*)\}/);
    assert.ok(phone, 'phone media query for the QR card is present');
    assert.match(phone[1], /flex-direction:\s*column/);
    assert.match(phone[1], /align-items:\s*stretch/);
    const stacked = css.match(/\.ypg-qr-card-container\.ypg-qr-card-stacked \{([^}]*)\}/);
    assert.ok(stacked, 'class-based stacked rule exists for mobile user agents on wide screens');
    assert.match(stacked[1], /flex-direction:\s*column/);
    assert.match(css, /\.ypg-qr-card-stacked \.ypg-qr-image-box \{[^}]*width:\s*200px/);
    assert.match(css, /\.ypg-qr-card-stacked \.ypg-qr-details-col \{[^}]*display:\s*none/);
  });

  test('the page marks the card stacked and keeps injected blocks outside the flex card', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../views/checkout.html'), 'utf8');
    assert.match(html, /card\.classList\.add\('ypg-qr-card-stacked'\)/);
    assert.match(html, /function qrCardOf\(box\)/);
    // banner above the card, hint + claim link below it
    assert.match(html, /qrCardOf\(box\)\.insertAdjacentElement\('beforebegin', el\)/);
    assert.match(html, /qrCardOf\(box\)\.insertAdjacentElement\('afterend', hint\)/);
    assert.match(html, /\(hint \|\| qrCardOf\(box\)\)\.insertAdjacentElement\('afterend', link\)/);
    // the generic desktop step card duplicates the mobile steps
    assert.match(html, /querySelectorAll\('\.ypg-instructions-card'\)\.forEach\(el => \{ el\.style\.display = 'none'; \}\)/);
  });

  test('the stylesheet link carries a content hash so a CSS deploy bypasses the 1-day asset cache', () => {
    const server = new CheckoutServer({ apiBaseUrl: 'http://127.0.0.1:1' });
    const html = server.renderHtml('pay_test', { amount: '599.00', merchantName: 'Test' });
    const expected = assetVersionOf(cssPath);
    assert.match(expected, /^[0-9a-f]{10}$/);
    assert.ok(html.includes(`/css/checkout.css?v=${expected}`), 'rendered page links the hashed stylesheet');
  });
});
