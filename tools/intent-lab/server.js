/**
 * Intent Lab — standalone diagnostic page for UPI app-launch links.
 *
 * Runs on this machine only (loopback), meant to be exposed for a few minutes through a
 * `cloudflared tunnel --url http://localhost:7100` quick tunnel so a phone can tap each link.
 * It never talks to the gateway; it only renders links built by ./links.js.
 *
 *   node tools/intent-lab/server.js            # http://127.0.0.1:7100/?vpa=...&name=...&amount=1.00[&mc=5399]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateQrSvg } from '@youpi/core';
import { buildIntentLabMatrix, parseLabInput } from './links.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const PORT = Number(process.env.LAB_PORT || 7100);
const HOST = process.env.LAB_HOST || '127.0.0.1';
const DEFAULTS = {
  vpa: process.env.LAB_VPA || 'merchant@upi',
  name: process.env.LAB_NAME || 'My Store',
  amount: process.env.LAB_AMOUNT || '1.00'
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const PLATFORM_BADGE = { ios: 'iPhone', android: 'Android', both: 'iPhone + Android' };
const KIND_LABEL = { generic: 'upi:// (system chooser)', scheme: 'app URL scheme', intent: 'Android intent:// with package', 'p2p-transfer': 'in-app transfer link', scanner: 'scanner deep link' };

function renderRow(row) {
  const label = row.label || `${row.appLabel} — ${KIND_LABEL[row.kind] || row.kind}`;
  return `<tr data-row="${escapeHtml(row.id)}" data-platform="${escapeHtml(row.platform)}" data-uri="${escapeHtml(row.uri)}">
    <td class="plat"><span class="badge ${escapeHtml(row.platform)}">${escapeHtml(PLATFORM_BADGE[row.platform] || row.platform)}</span></td>
    <td class="what"><div class="label">${escapeHtml(label)}</div><code class="uri">${escapeHtml(row.uri)}</code></td>
    <td class="act"><a class="tap" href="${escapeHtml(row.uri)}">Tap to open</a><button type="button" class="copy">Copy</button></td>
    <td class="res"><select class="result"><option value="">— result —</option><option value="worked">Opened with amount, paid</option><option value="opened-no-amount">Opened, amount missing</option><option value="scanner-opened">Scanner opened</option><option value="home-only">App opened on home screen</option><option value="refused">Refused / risk error</option><option value="no-app">Nothing happened</option><option value="other">Other (see note)</option></select><input class="note" type="text" placeholder="note (error text, app version…)"></td>
  </tr>`;
}

function renderSections(matrix, qs) {
  let html = '';
  for (const set of matrix.sets) {
    html += `<section class="set" id="set-${escapeHtml(set.id)}">
      <h2>${escapeHtml(set.label)}</h2>
      <div class="setbody">
        <figure><img src="/qr.svg?${escapeHtml(qs)}&amp;set=${escapeHtml(set.id)}" alt="QR for this parameter set" width="160" height="160"><figcaption>QR of the generic link (scan with any app to compare)</figcaption></figure>
        <table><tbody>${set.rows.map(renderRow).join('')}</tbody></table>
      </div>
    </section>`;
  }
  html += `<section class="set" id="set-p2p-style"><h2>In-app transfer links (not UPI intents)</h2>
    <p class="hint">These open the app's own "send money" screen instead of raising a UPI intent, so they are the only candidates that can legally work with a personal UPI ID.</p>
    <table><tbody>${matrix.p2pStyle.map(renderRow).join('')}</tbody></table></section>`;
  html += `<section class="set" id="set-scanner"><h2>Round 3 — scanner deep links</h2>
    <p class="hint">Goal: one tap opens the app's QR scanner (or hands it our QR string as if scanned). Scanning is exempt from the intent block. Record: "scanner opened", "app opened on home screen", or "nothing". If a scanner opens, pick the saved QR from the gallery and see whether ₹1 to ThinkLayers goes through.</p>
    <table><tbody>${matrix.scanner.map(renderRow).join('')}</tbody></table></section>`;
  return html;
}

function render(matrix, qs, pageUrl) {
  const i = matrix.input;
  const gpayJson = JSON.stringify({ ...matrix.gpayPaymentRequest, data: { ...matrix.gpayPaymentRequest.data, url: pageUrl } });
  return TEMPLATE
    .replace('{{SECTIONS}}', renderSections(matrix, qs))
    .replace(/{{VPA}}/g, escapeHtml(i.payeeVpa))
    .replace(/{{NAME}}/g, escapeHtml(i.payeeName))
    .replace(/{{AMOUNT}}/g, escapeHtml(matrix.gpayPaymentRequest.total.amount.value))
    .replace(/{{MC}}/g, escapeHtml(i.merchantCode || ''))
    .replace(/{{TR}}/g, escapeHtml(i.transactionRef))
    .replace('{{GPAY_REQUEST_JSON}}', escapeHtml(gpayJson))
    .replace('{{GPAY_REQUEST_SCRIPT_JSON}}', gpayJson.replace(/</g, '\\u003c').replace(/-->/g, '--\\u003e'));
}

const RESULTS_FILE = process.env.LAB_RESULTS_FILE || path.join(__dirname, 'results.local.json');

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}${url.search} ua=${String(req.headers['user-agent'] || '').slice(0, 60)}`);
  const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  try {
    if (req.method === 'POST' && url.pathname === '/results') {
      const body = JSON.parse(await readBody(req));
      if (!body || typeof body.results !== 'object') throw new Error('results object required');
      let all = {};
      try { all = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8')); } catch { all = {}; }
      const key = `${body.platform || 'unknown'}:${String(body.device || '').slice(0, 80)}`;
      all[key] = { device: body.device, platform: body.platform, storageError: body.storageError || null, receivedAt: new Date().toISOString(), results: body.results };
      fs.writeFileSync(RESULTS_FILE, JSON.stringify(all, null, 2));
      console.log(`[results] ${key}: ${Object.keys(body.results).length} rows${body.storageError ? ' storageError=' + body.storageError : ''}`);
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (url.pathname === '/' || url.pathname === '/qr.svg') {
      const input = parseLabInput(url.searchParams, DEFAULTS);
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const pageUrl = `${proto}://${req.headers.host}${url.pathname === '/' ? url.search : ''}`;
      const matrix = buildIntentLabMatrix({ ...input, pageUrl });
      if (url.pathname === '/qr.svg') {
        const set = matrix.sets.find((s) => s.id === url.searchParams.get('set')) || matrix.sets[0];
        res.writeHead(200, { ...headers, 'Content-Type': 'image/svg+xml' });
        res.end(generateQrSvg(set.genericUri, 320));
        return;
      }
      const qs = new URLSearchParams({ vpa: input.payeeVpa, name: input.payeeName, amount: matrix.gpayPaymentRequest.total.amount.value, tr: input.transactionRef, ...(input.merchantCode ? { mc: input.merchantCode } : {}) }).toString();
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(render(matrix, qs, pageUrl));
      return;
    }
    res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    res.writeHead(400, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Bad input: ${err.message}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  http.createServer(handle).listen(PORT, HOST, () => {
    console.log(`Intent Lab listening on http://${HOST}:${PORT}/  (defaults: ${DEFAULTS.vpa}, ₹${DEFAULTS.amount})`);
    console.log(`Expose it for a phone with:  cloudflared tunnel --url http://${HOST}:${PORT}`);
  });
}
