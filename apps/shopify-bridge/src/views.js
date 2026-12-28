const escape = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout(title, body, brand) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · ${escape(brand)}</title>
<style>
  :root{color-scheme:light}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1b1f24}
  main{max-width:440px;margin:8vh auto;padding:32px 28px;background:#fff;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.08)}
  h1{font-size:22px;margin:0 0 8px}
  p{line-height:1.5;margin:8px 0}
  label{display:block;font-size:13px;font-weight:600;margin:16px 0 6px}
  input{width:100%;box-sizing:border-box;padding:12px 14px;font-size:16px;border:1px solid #cfd5dd;border-radius:10px}
  button,a.btn{display:inline-block;margin-top:16px;padding:12px 18px;font-size:15px;font-weight:600;border:0;border-radius:10px;background:#111;color:#fff;cursor:pointer;text-decoration:none}
  .muted{color:#5c6672;font-size:13px}
  .err{background:#fff2f0;border:1px solid #ffccc7;padding:10px 12px;border-radius:10px;color:#a8071a}
</style></head><body><main>${body}</main></body></html>`;
}

export function renderPayForm(brand, { error = '', orderNumber = '' } = {}) {
  return layout('Pay for your order', `
    <h1>Pay for your order with UPI</h1>
    <p class="muted">Enter the order number from your confirmation page or email (for example <strong>1021</strong>).</p>
    ${error ? `<p class="err">${escape(error)}</p>` : ''}
    <form method="post" action="/pay">
      <label for="order">Order number</label>
      <input id="order" name="order" inputmode="numeric" autocomplete="off" required value="${escape(orderNumber)}" placeholder="1021">
      <button type="submit">Continue to UPI payment</button>
    </form>`, brand);
}

export function renderMessage(brand, title, message, { link = null, linkText = 'Back to store' } = {}) {
  return layout(title, `
    <h1>${escape(title)}</h1>
    <p>${escape(message)}</p>
    ${link ? `<a class="btn" href="${escape(link)}">${escape(linkText)}</a>` : ''}`, brand);
}
