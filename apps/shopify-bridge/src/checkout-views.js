import { toRupeesString } from '@youpi/common';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (amt, cur = 'INR') => `${cur === 'INR' ? '₹' : cur + ' '}${Number(amt).toFixed(2)}`;

export const INDIAN_STATES = [
  ['AN', 'Andaman and Nicobar Islands'], ['AP', 'Andhra Pradesh'], ['AR', 'Arunachal Pradesh'], ['AS', 'Assam'], ['BR', 'Bihar'],
  ['CH', 'Chandigarh'], ['CT', 'Chhattisgarh'], ['DN', 'Dadra and Nagar Haveli'], ['DD', 'Daman and Diu'], ['DL', 'Delhi'], ['GA', 'Goa'],
  ['GJ', 'Gujarat'], ['HR', 'Haryana'], ['HP', 'Himachal Pradesh'], ['JK', 'Jammu and Kashmir'], ['JH', 'Jharkhand'], ['KA', 'Karnataka'],
  ['KL', 'Kerala'], ['LA', 'Ladakh'], ['LD', 'Lakshadweep'], ['MP', 'Madhya Pradesh'], ['MH', 'Maharashtra'], ['MN', 'Manipur'], ['ML', 'Meghalaya'],
  ['MZ', 'Mizoram'], ['NL', 'Nagaland'], ['OR', 'Odisha'], ['PY', 'Puducherry'], ['PB', 'Punjab'], ['RJ', 'Rajasthan'], ['SK', 'Sikkim'],
  ['TN', 'Tamil Nadu'], ['TS', 'Telangana'], ['TR', 'Tripura'], ['UP', 'Uttar Pradesh'], ['UK', 'Uttarakhand'], ['WB', 'West Bengal']
];

export function metaPixelHead(pixelId, events = []) {
  const id = String(pixelId || '').replace(/[^0-9]/g, '');
  if (!id) return '';
  const calls = events.map(([name, data, opts]) => `fbq('track', ${JSON.stringify(name)}, ${JSON.stringify(data || {})}${opts ? ', ' + JSON.stringify(opts) : ''});`).join('\n');
  return `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init', '${id}');
fbq('track', 'PageView');
${calls}</script><noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${id}&ev=PageView&noscript=1"/></noscript>`;
}

function brandHeader(brand, { logoUrl = '', storeUrl = '' } = {}) {
  const inner = logoUrl
    ? `<img src="${esc(logoUrl)}" alt="${esc(brand)}" class="brand-logo">`
    : `<span class="brand-name">${esc(brand)}</span>`;
  const link = storeUrl ? `<a href="${esc(storeUrl)}" class="brand-link">${inner}</a>` : `<span class="brand-link">${inner}</span>`;
  return `<header class="brand"><div class="brand-in">${link}<span class="secure">&#128274; Secure UPI checkout</span></div></header>`;
}

function page(title, brand, body, { refreshSeconds = null, storeUrl = '', pixel = '', logoUrl = '', extraHead = '' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''}
${pixel}
<title>${esc(title)} · ${esc(brand)}</title>
<style>
  :root{color-scheme:light}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1b1f24}
  .wrap{max-width:960px;margin:0 auto;padding:24px 16px;display:grid;grid-template-columns:1fr;gap:20px}
  @media(min-width:800px){.wrap{grid-template-columns:1.2fr .8fr;padding:40px 24px}}
  .card{background:#fff;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.06);padding:24px}
  h1{font-size:22px;margin:0 0 6px}h2{font-size:16px;margin:0 0 12px}
  p{line-height:1.5;margin:8px 0}.muted{color:#5c6672;font-size:13px}
  label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
  input,select{width:100%;padding:12px 14px;font-size:16px;border:1px solid #cfd5dd;border-radius:10px;background:#fff}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  button,a.btn{display:inline-block;width:100%;margin-top:18px;padding:14px 18px;font-size:16px;font-weight:700;border:0;border-radius:12px;background:#111;color:#fff;cursor:pointer;text-decoration:none;text-align:center}
  a.link{color:#111}
  .err{background:#fff2f0;border:1px solid #ffccc7;padding:10px 12px;border-radius:10px;color:#a8071a;margin:10px 0}
  .item{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid #eef0f3}
  .item img{width:56px;height:56px;object-fit:cover;border-radius:8px;background:#eee}
  .item .t{flex:1}.item .q{color:#5c6672;font-size:13px}
  .tot{display:flex;justify-content:space-between;padding:6px 0}.tot.big{font-size:18px;font-weight:700;border-top:1px solid #eef0f3;margin-top:8px;padding-top:12px}
  .rate{display:flex;gap:10px;align-items:center;padding:10px 12px;border:1px solid #cfd5dd;border-radius:10px;margin:8px 0}
  .rate input{width:auto}
  .spinner{width:34px;height:34px;border:4px solid #e5e7eb;border-top-color:#111;border-radius:50%;animation:s 1s linear infinite;margin:12px auto}
  @keyframes s{to{transform:rotate(360deg)}}
  .center{text-align:center}
  .brand{background:#fff;border-bottom:1px solid #e8ebef}
  .brand-in{max-width:960px;margin:0 auto;padding:12px 16px;display:flex;align-items:center;justify-content:space-between;gap:12px}
  .brand-link{display:inline-flex;align-items:center;color:#111;text-decoration:none}
  .brand-logo{height:30px;width:auto;max-width:170px;object-fit:contain}
  .brand-name{font-weight:800;font-size:18px;letter-spacing:.2px}
  .secure{font-size:12px;color:#1a7f37;font-weight:600;white-space:nowrap}
  .strip{display:flex;gap:12px;align-items:center}
  .strip img{width:64px;height:64px;object-fit:cover;border-radius:10px;background:#eee}
  .strip .t{flex:1;min-width:0}.strip .t .n{font-weight:700;font-size:15px}.strip .t .v{color:#5c6672;font-size:13px}
  .strip .p{text-align:right}.strip .p .a{font-weight:800;font-size:18px}.strip .p .f{color:#1a7f37;font-size:12px;font-weight:700}
  .badges{display:flex;flex-wrap:wrap;gap:6px 14px;margin:12px 0 0;padding:0;list-style:none;font-size:13px;color:#1a7f37;font-weight:600}
  .hint{font-size:12px;color:#5c6672;margin:6px 0 0}.hint.ok{color:#1a7f37}
  .m-only{display:block}.d-only{display:none}
  @media(min-width:800px){.m-only{display:none}.d-only{display:block}}
</style>${extraHead}</head><body>${brandHeader(brand, { logoUrl, storeUrl })}<div class="wrap">${body}</div></body></html>`;
}

function summaryCard(calc, { showShipping = true, freeShipping = false, className = '' } = {}) {
  if (!calc) return `<div class="card ${className}"><h2>Your order</h2><p class="muted">Loading…</p></div>`;
  const cur = calc.currencyCode || 'INR';
  const items = (calc.lineItems || []).map(li => `
    <div class="item">
      ${li.image?.url ? `<img src="${esc(li.image.url)}" alt="">` : '<div class="item-ph"></div>'}
      <div class="t"><div>${esc(li.title)}</div><div class="q">${li.variantTitle && li.variantTitle !== 'Default Title' ? esc(li.variantTitle) + ' · ' : ''}Qty ${li.quantity}</div></div>
      <div>${money(li.discountedTotalSet?.shopMoney?.amount ?? 0, cur)}</div>
    </div>`).join('');
  const sub = calc.subtotalPriceSet?.shopMoney?.amount ?? 0;
  const ship = calc.totalShippingPriceSet?.shopMoney?.amount ?? 0;
  const tax = calc.totalTaxSet?.shopMoney?.amount ?? 0;
  const disc = calc.totalDiscountsSet?.shopMoney?.amount ?? 0;
  const total = calc.totalPriceSet?.shopMoney?.amount ?? 0;
  const shippingCell = calc.shippingLine ? (Number(ship) === 0 ? 'Free' : money(ship, cur)) : (freeShipping ? 'Free' : 'Calculated at payment');
  return `<div class="card ${className}">
    <h2>Your order</h2>
    ${items}
    <div class="tot"><span>Subtotal</span><span>${money(sub, cur)}</span></div>
    ${Number(disc) > 0 ? `<div class="tot"><span>Discount</span><span>−${money(disc, cur)}</span></div>` : ''}
    ${showShipping ? `<div class="tot"><span>Shipping</span><span>${shippingCell}</span></div>` : ''}
    ${!calc.taxesIncluded && Number(tax) > 0 ? `<div class="tot"><span>Tax</span><span>${money(tax, cur)}</span></div>` : ''}
    <div class="tot big"><span>Total</span><span>${money(total, cur)}</span></div>
    ${calc.taxesIncluded && Number(tax) > 0 ? `<p class="muted">Includes ${money(tax, cur)} in taxes</p>` : ''}
  </div>`;
}

/** Compact product + total strip shown above the form on phones (the full summary sits below the fold there). */
function orderStrip(calc, { freeShipping = false } = {}) {
  if (!calc) return '';
  const cur = calc.currencyCode || 'INR';
  const items = calc.lineItems || [];
  const first = items[0];
  const count = items.reduce((n, li) => n + (Number(li.quantity) || 0), 0);
  const total = calc.totalPriceSet?.shopMoney?.amount ?? 0;
  const title = first ? `${esc(first.title)}${items.length > 1 ? ` + ${items.length - 1} more` : ''}` : 'Your order';
  const variant = first && first.variantTitle && first.variantTitle !== 'Default Title' ? `${esc(first.variantTitle)} · ` : '';
  return `<div class="card m-only"><div class="strip">
    ${first?.image?.url ? `<img src="${esc(first.image.url)}" alt="">` : '<div class="item-ph"></div>'}
    <div class="t"><div class="n">${title}</div><div class="v">${variant}Qty ${count}</div></div>
    <div class="p"><div class="a">${money(total, cur)}</div>${freeShipping ? '<div class="f">Free shipping</div>' : ''}</div>
  </div></div>`;
}

/** Autofills city + state from a 6-digit PIN using India Post's public lookup; fields stay editable. */
const PIN_LOOKUP_SCRIPT = `<script>(function(){
  var zip=document.getElementById('zip'),city=document.getElementById('city'),st=document.getElementById('provinceCode'),hint=document.getElementById('pinHint');
  if(!zip||!city||!st)return;
  var norm=function(x){return String(x||'').toLowerCase().replace(/&/g,'and').replace(/[^a-z]/g,'');};
  var opts=Array.prototype.slice.call(st.options).map(function(o){return {v:o.value,k:norm(o.textContent)};});
  var last='';
  function lookup(pin){
    if(pin===last)return;last=pin;
    if(hint){hint.textContent='Looking up your city and state…';hint.className='hint';}
    fetch('https://api.postalpincode.in/pincode/'+pin,{headers:{'Accept':'application/json'}}).then(function(r){return r.json();}).then(function(d){
      var po=d&&d[0]&&d[0].Status==='Success'&&d[0].PostOffice&&d[0].PostOffice[0];
      if(!po){if(hint){hint.textContent='PIN not found. Please fill in city and state.';hint.className='hint';}return;}
      if(!city.value.trim())city.value=po.District||po.Block||'';
      var want=norm(po.State),m=opts.filter(function(o){return o.v&&(o.k===want||o.k.indexOf(want)===0||want.indexOf(o.k)===0);})[0];
      if(m&&!st.value)st.value=m.v;
      if(hint){hint.textContent=(city.value&&st.value)?'\\u2713 City and state filled from PIN code':'Please check city and state.';hint.className='hint ok';}
    }).catch(function(){if(hint){hint.textContent='';}});
  }
  zip.addEventListener('input',function(){var v=zip.value.replace(/\\D/g,'').slice(0,6);if(zip.value!==v)zip.value=v;if(v.length===6)lookup(v);});
  if(/^[1-9][0-9]{5}$/.test(zip.value)&&(!city.value||!st.value))lookup(zip.value);
})();</script>`;

export function renderCheckoutForm(brand, checkout, calc, { errors = [], storeUrl = '', pixelId = '', logoUrl = '', freeShipping = false, trustLine = '' } = {}) {
  const pixel = metaPixelHead(pixelId, [['InitiateCheckout', {
    content_type: 'product',
    content_ids: (checkout.items || []).map(i => String(i.variantId)),
    num_items: (checkout.items || []).reduce((n, i) => n + (Number(i.quantity) || 0), 0),
    value: Number(calc?.totalPriceSet?.shopMoney?.amount || 0),
    currency: calc?.currencyCode || 'INR'
  }]]);
  const c = checkout.contact || {};
  const a = checkout.address || {};
  const fullName = [a.firstName, a.lastName].filter(Boolean).join(' ');
  const states = INDIAN_STATES.map(([code, name]) => `<option value="${code}" ${a.provinceCode === code ? 'selected' : ''}>${esc(name)}</option>`).join('');
  const cur = calc?.currencyCode || 'INR';
  const total = calc?.totalPriceSet?.shopMoney?.amount;
  const payLabel = total != null ? `Pay ${money(total, cur)} with UPI` : 'Pay with UPI';
  const badges = [freeShipping ? 'Free shipping' : null, 'Pay securely with any UPI app', 'Order confirmed instantly after payment'].filter(Boolean);
  const phone = String(c.phone || '').replace(/^\+91/, '');
  return page('Checkout', brand, `
    ${orderStrip(calc, { freeShipping })}
    <div class="card">
      <h1>Delivery details</h1>
      <p class="muted">Takes under a minute. You pay by UPI on the next screen; the order is placed the moment the payment is confirmed.</p>
      ${errors.length ? `<div class="err">${errors.map(esc).join('<br>')}</div>` : ''}
      <form method="post" action="/checkout/${esc(checkout.id)}/pay" novalidate>
        <label for="phone">Mobile number</label>
        <input id="phone" name="phone" type="tel" required value="${esc(phone)}" autocomplete="tel-national" inputmode="numeric" maxlength="13" placeholder="10-digit mobile number">
        <label for="fullName">Full name</label>
        <input id="fullName" name="fullName" required value="${esc(fullName)}" autocomplete="name" placeholder="Name of the person receiving the parcel">
        <label for="zip">PIN code</label>
        <input id="zip" name="zip" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6" value="${esc(a.zip)}" autocomplete="postal-code" placeholder="6-digit PIN code">
        <p class="hint" id="pinHint">City and state fill in automatically from your PIN code.</p>
        <label for="address1">House no., street, area</label>
        <input id="address1" name="address1" required value="${esc(a.address1)}" autocomplete="address-line1" placeholder="Flat 12, Sunrise Apartments, MG Road">
        <label for="address2">Landmark <span class="muted" style="font-weight:400">(optional)</span></label>
        <input id="address2" name="address2" value="${esc(a.address2)}" autocomplete="address-line2" placeholder="Near City Hospital">
        <div class="row">
          <div><label for="city">City</label><input id="city" name="city" required value="${esc(a.city)}" autocomplete="address-level2"></div>
          <div><label for="provinceCode">State</label><select id="provinceCode" name="provinceCode" required><option value="">Select state</option>${states}</select></div>
        </div>
        <label for="email">Email <span class="muted" style="font-weight:400">(optional, for the order confirmation)</span></label>
        <input id="email" name="email" type="email" value="${esc(c.email)}" autocomplete="email" inputmode="email">
        <button type="submit">${esc(payLabel)}</button>
        ${trustLine ? `<p class="center" style="margin:10px 0 0;font-size:13px;font-weight:600;color:#1a7f37">${esc(trustLine)}</p>` : ''}
        <ul class="badges">${badges.map(b => `<li>&#10003; ${esc(b)}</li>`).join('')}</ul>
        <p class="center muted" style="margin-top:10px">GPay · PhonePe · Paytm · CRED · any UPI app</p>
        ${storeUrl ? `<p class="center muted"><a class="link" href="${esc(storeUrl)}/cart">← Back to cart</a></p>` : ''}
      </form>
    </div>
    ${summaryCard(calc, { showShipping: true, freeShipping, className: 'd-only' })}
    ${PIN_LOOKUP_SCRIPT}`, { pixel, logoUrl, storeUrl });
}

export function renderReview(brand, checkout, calc, rates, { errors = [], storeUrl = '' } = {}) {
  const cur = calc?.currencyCode || 'INR';
  const chosen = checkout.shipping?.handle || rates[0]?.handle;
  const rateHtml = rates.map(r => `
    <label class="rate"><input type="radio" name="shippingRateHandle" value="${esc(r.handle)}" ${r.handle === chosen ? 'checked' : ''}>
      <span style="flex:1">${esc(r.title)}</span><strong>${Number(r.price.amount) === 0 ? 'Free' : money(r.price.amount, cur)}</strong></label>`).join('');
  const a = checkout.address || {};
  return page('Shipping & payment', brand, `
    <div class="card">
      <h1>Shipping &amp; payment</h1>
      ${errors.length ? `<div class="err">${errors.map(esc).join('<br>')}</div>` : ''}
      <p class="muted">Deliver to: ${esc(a.firstName)} ${esc(a.lastName)}, ${esc(a.address1)}${a.address2 ? ', ' + esc(a.address2) : ''}, ${esc(a.city)} ${esc(a.zip)}, ${esc(a.provinceCode)} · <a class="link" href="/checkout/${esc(checkout.id)}">Edit</a></p>
      <form method="post" action="/checkout/${esc(checkout.id)}/pay">
        <h2 style="margin-top:18px">Shipping method</h2>
        ${rateHtml || '<p class="err">No shipping method is available for this address.</p>'}
        <h2 style="margin-top:22px">Payment</h2>
        <p>Pay by UPI with GPay, PhonePe, Paytm, CRED or any UPI app. You'll return here automatically once the payment is confirmed.</p>
        <button type="submit" ${rates.length ? '' : 'disabled'}>Pay with UPI</button>
      </form>
    </div>
    ${summaryCard(calc, { showShipping: true })}`, { storeUrl });
}

/**
 * "I have paid" card: the customer types the UPI transaction ID / UTR and the order is created with
 * payment pending for the merchant to verify. Embedded below the waiting / review pages and rendered
 * on its own by renderClaimPage. Stable ids (for the gateway page link and tests):
 * #utr-claim, #utr-claim-form, #utr, #utr-claim-error, #utr-claim-submit, #utr-claim-retry.
 */
export function claimFormCard(checkout, { error = '', utr = '', retryLink = null, heading = 'Did you already pay?', intro = null } = {}) {
  const total = checkout.totalPaise != null ? `₹${toRupeesString(checkout.totalPaise)}` : '';
  const text = intro ?? `If the money has already left your account${total ? ` (${total})` : ''}, enter the UPI transaction ID from your payment app and we'll place your order right away. We verify it against the bank statement.`;
  return `
    <div class="card" id="utr-claim" style="grid-column:1 / -1;max-width:520px;margin:0 auto;width:100%">
      <h1>${esc(heading)}</h1>
      <p>${esc(text)}</p>
      ${error ? `<div class="err" id="utr-claim-error" role="alert">${esc(error)}</div>` : ''}
      <form method="post" action="/checkout/${esc(checkout.id)}/claim" id="utr-claim-form">
        <label for="utr">UPI transaction ID / UTR${total ? ` <span class="muted" style="font-weight:400">· payment of ${esc(total)}</span>` : ''}</label>
        <input id="utr" name="utr" type="text" required inputmode="numeric" autocomplete="off" autocapitalize="characters" spellcheck="false" minlength="10" maxlength="40" placeholder="12-digit number, e.g. 412345678901" value="${esc(utr)}">
        <details style="margin-top:12px"><summary class="muted" style="cursor:pointer">Where to find it</summary>
          <ul class="muted" style="margin:8px 0 0 18px;padding:0;line-height:1.6">
            <li><strong>Google Pay:</strong> open the payment → <em>UPI transaction ID</em></li>
            <li><strong>PhonePe:</strong> payment details → <em>UTR</em></li>
            <li><strong>Paytm:</strong> payment details → <em>UPI Ref No</em></li>
          </ul>
        </details>
        <button type="submit" id="utr-claim-submit">Confirm my payment</button>
      </form>
      ${retryLink ? `<p class="center muted" style="margin-top:14px"><a class="link" id="utr-claim-retry" href="${esc(retryLink)}">Try paying again</a></p>` : ''}
    </div>`;
}

/** Standalone claim page (failed / expired / cancelled session, or opened directly from the gateway page). */
export function renderClaimPage(brand, checkout, { error = '', utr = '', retryLink = null, storeUrl = '', pollCheckoutId = null, intro = null, logoUrl = '' } = {}) {
  // Keep polling: the bank alert may still arrive and complete the order while the customer is here.
  const poll = pollCheckoutId ? `<script>(function(){var n=0;function p(){fetch('/checkout/${esc(pollCheckoutId)}/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){if(s.redirect){location.replace(s.redirect);return;}if(++n<60)setTimeout(p,3000);}).catch(function(){if(++n<60)setTimeout(p,5000);});}setTimeout(p,3000);})();</script>` : '';
  return page('Did you already pay?', brand, `${claimFormCard(checkout, { error, utr, retryLink, intro })}${poll}`, { storeUrl, logoUrl });
}

export function renderWaiting(brand, checkout, { storeUrl = '', pixelId = '', extra = '', logoUrl = '' } = {}) {
  const total = checkout.totalPaise != null ? `₹${toRupeesString(checkout.totalPaise)}` : '';
  const pixel = metaPixelHead(pixelId);
  const purchaseData = JSON.stringify({
    content_type: 'product',
    content_ids: (checkout.items || []).map(i => String(i.variantId)),
    num_items: (checkout.items || []).reduce((n, i) => n + (Number(i.quantity) || 0), 0),
    value: checkout.totalPaise != null ? Number(toRupeesString(checkout.totalPaise)) : 0,
    currency: checkout.currency || 'INR'
  });
  return page('Confirming payment', brand, `
    <div class="card center" style="grid-column:1 / -1;max-width:520px;margin:0 auto">
      <div class="spinner"></div>
      <h1>Confirming your payment…</h1>
      <p>We're waiting for the bank to confirm your UPI payment${total ? ` of <strong>${total}</strong>` : ''}. This usually takes a few seconds. Keep this page open.</p>
      <p class="muted">Order reference ${esc(checkout.draftName || checkout.id)}</p>
      ${checkout.youpiPaymentId ? `<p class="muted"><a class="link" href="/checkout/${esc(checkout.id)}/pay">Payment page closed before paying? Reopen it</a></p>` : ''}
    </div>
    ${extra}
    <script>
      (function(){var tries=0;var fired=false;function go(url){location.replace(url);}function poll(){fetch('/checkout/${esc(checkout.id)}/status',{cache:'no-store'}).then(r=>r.json()).then(function(s){
        if(s.redirect){
          if(window.fbq && !fired){fired=true;try{var d=${purchaseData};if(s.orderName)d.order_id=s.orderName;window.fbq('track','Purchase',d,{eventID:'order-'+(s.orderName||'${esc(checkout.id)}')});}catch(e){}setTimeout(function(){go(s.redirect);},500);return;}
          go(s.redirect);return;}
        if(s.status==='failed'||s.status==='review'){location.reload();return;}
        if(++tries<120)setTimeout(poll,3000);}).catch(function(){if(++tries<120)setTimeout(poll,5000);});}
      setTimeout(poll,2500);})();
    </script>`, { storeUrl, pixel , logoUrl });
}

export function renderCheckoutMessage(brand, title, message, { link = null, linkText = 'Back to store', storeUrl = '', pollCheckoutId = null, extra = '', logoUrl = '' } = {}) {
  // pollCheckoutId: keep polling for a late completion (e.g. the gateway cancelled and re-created the
  // session on the payer's device, and the bank alert then arrived for the new session).
  const poll = pollCheckoutId ? `<script>(function(){var n=0;function p(){fetch('/checkout/${esc(pollCheckoutId)}/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){if(s.redirect){location.replace(s.redirect);return;}if(++n<60)setTimeout(p,3000);}).catch(function(){if(++n<60)setTimeout(p,5000);});}setTimeout(p,3000);})();</script>` : '';
  return page(title, brand, `
    <div class="card" style="grid-column:1 / -1;max-width:520px;margin:0 auto">
      <h1>${esc(title)}</h1>
      <p>${esc(message)}</p>
      ${link ? `<a class="btn" href="${esc(link)}">${esc(linkText)}</a>` : ''}
    </div>${extra}${poll}`, { storeUrl , logoUrl });
}
