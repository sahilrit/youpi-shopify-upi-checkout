import { toPaise } from '@youpi/common';

const ORDER_FIELDS = `
  id
  name
  legacyResourceId
  confirmationNumber
  displayFinancialStatus
  paymentGatewayNames
  statusPageUrl
  email
  phone
  totalPriceSet { shopMoney { amount currencyCode } }
  totalOutstandingSet { shopMoney { amount currencyCode } }
`;

/**
 * Minimal Shopify Admin GraphQL client (no SDK dependency). Uses a custom-app
 * Admin API access token. Only the handful of operations the bridge needs.
 */
export class ShopifyAdminClient {
  constructor({ shopDomain, accessToken, clientId = '', clientSecret = '', apiVersion = '2026-10', apiBase = null, fetchImpl = fetch }) {
    this.shopDomain = shopDomain;
    this.staticToken = accessToken || '';
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    const base = apiBase ? apiBase.replace(/\/+$/, '') : `https://${shopDomain}`;
    this.endpoint = `${base}/admin/api/${apiVersion}/graphql.json`;
    this.tokenEndpoint = `${base}/admin/oauth/access_token`;
    this.fetch = fetchImpl;
    this.cachedToken = null;   // { token, expiresAt }
    this.tokenPromise = null;
  }

  get enabled() { return Boolean(this.shopDomain && (this.staticToken || (this.clientId && this.clientSecret))); }

  /** Static token (legacy custom app) or a cached client-credentials token (Dev Dashboard app). */
  async getAccessToken(forceRefresh = false) {
    if (this.staticToken) return this.staticToken;
    const now = Date.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt - now > 5 * 60 * 1000) return this.cachedToken.token;
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.clientSecret });
        const res = await this.fetch(this.tokenEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString()
        });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { throw new Error(`Shopify token endpoint returned non-JSON [HTTP ${res.status}]: ${text.slice(0, 200)}`); }
        if (!res.ok || !json.access_token) throw new Error(`Shopify client-credentials grant failed [HTTP ${res.status}]: ${text.slice(0, 300)}`);
        const ttlMs = Number(json.expires_in || 86400) * 1000;
        this.cachedToken = { token: json.access_token, expiresAt: Date.now() + ttlMs };
        return this.cachedToken.token;
      })().finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  async graphql(query, variables = {}, _retry = true) {
    if (!this.enabled) throw new Error('Shopify Admin API is not configured (SHOPIFY_SHOP_DOMAIN plus SHOPIFY_ADMIN_ACCESS_TOKEN or SHOPIFY_CLIENT_ID/SHOPIFY_CLIENT_SECRET).');
    const token = await this.getAccessToken();
    const res = await this.fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables })
    });
    const text = await res.text();
    if (res.status === 401 && !this.staticToken && _retry) {
      // Token expired or revoked: mint a fresh one and retry once.
      await this.getAccessToken(true);
      return this.graphql(query, variables, false);
    }
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`Shopify Admin API returned non-JSON [HTTP ${res.status}]: ${text.slice(0, 200)}`); }
    if (!res.ok) throw new Error(`Shopify Admin API error [HTTP ${res.status}]: ${text.slice(0, 300)}`);
    if (json.errors?.length) throw new Error(`Shopify Admin API GraphQL errors: ${JSON.stringify(json.errors).slice(0, 300)}`);
    return json.data;
  }

  async getOrderByNumber(orderNumber) {
    const data = await this.graphql(
      `query BridgeOrderByName($q: String!) { orders(first: 1, query: $q) { nodes { ${ORDER_FIELDS} } } }`,
      { q: `name:#${orderNumber}` }
    );
    const node = data?.orders?.nodes?.[0];
    return node ? normalizeOrder(node) : null;
  }

  async getOrderById(orderGid) {
    const data = await this.graphql(
      `query BridgeOrderById($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`,
      { id: orderGid }
    );
    return data?.order ? normalizeOrder(data.order) : null;
  }

  async markAsPaid(orderGid) {
    const data = await this.graphql(
      `mutation BridgeMarkPaid($input: OrderMarkAsPaidInput!) {
        orderMarkAsPaid(input: $input) {
          order { id displayFinancialStatus }
          userErrors { field message }
        }
      }`,
      { input: { id: orderGid } }
    );
    const payload = data?.orderMarkAsPaid;
    const errors = payload?.userErrors || [];
    if (errors.length) throw new Error(`orderMarkAsPaid rejected: ${errors.map(e => e.message).join('; ')}`);
    return payload?.order;
  }

  async addTags(orderGid, tags) {
    const data = await this.graphql(
      `mutation BridgeTags($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
      }`,
      { id: orderGid, tags }
    );
    const errors = data?.tagsAdd?.userErrors || [];
    if (errors.length) throw new Error(`tagsAdd rejected: ${errors.map(e => e.message).join('; ')}`);
  }

  async removeTags(orderGid, tags) {
    const data = await this.graphql(
      `mutation BridgeTagsRemove($id: ID!, $tags: [String!]!) {
        tagsRemove(id: $id, tags: $tags) { userErrors { field message } }
      }`,
      { id: orderGid, tags }
    );
    const errors = data?.tagsRemove?.userErrors || [];
    if (errors.length) throw new Error(`tagsRemove rejected: ${errors.map(e => e.message).join('; ')}`);
  }

  /** Writes one metafield in the `youpi` namespace on any owner (order, draft order, ...). */
  async setMetafield(ownerGid, key, value, type = 'single_line_text_field') {
    const data = await this.graphql(
      `mutation BridgeMetafield($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
      { metafields: [{ ownerId: ownerGid, namespace: 'youpi', key, type, value: String(value) }] }
    );
    const errors = data?.metafieldsSet?.userErrors || [];
    if (errors.length) throw new Error(`metafieldsSet rejected: ${errors.map(e => e.message).join('; ')}`);
  }

  async setLastEventMetafield(orderGid, eventRecord) {
    return this.setMetafield(orderGid, 'last_event', JSON.stringify(eventRecord), 'json');
  }
}

const DRAFT_FIELDS = `
  id
  legacyResourceId
  name
  status
  totalPriceSet { shopMoney { amount currencyCode } }
  order { id legacyResourceId name statusPageUrl displayFinancialStatus }
`;

const CALC_FIELDS = `
  currencyCode
  taxesIncluded
  lineItems {
    title variantTitle quantity requiresShipping
    originalUnitPriceSet { shopMoney { amount currencyCode } }
    discountedTotalSet { shopMoney { amount currencyCode } }
    image { url }
  }
  availableShippingRates { handle title price { amount currencyCode } }
  shippingLine { title }
  subtotalPriceSet { shopMoney { amount currencyCode } }
  totalShippingPriceSet { shopMoney { amount currencyCode } }
  totalTaxSet { shopMoney { amount currencyCode } }
  totalDiscountsSet { shopMoney { amount currencyCode } }
  totalPriceSet { shopMoney { amount currencyCode } }
  warnings { message }
`;

/** Pay-first flow helpers: Shopify prices the cart through a draft order. */
ShopifyAdminClient.prototype.calculateDraft = async function (input) {
  const data = await this.graphql(
    `mutation BridgeCalc($input: DraftOrderInput!) { draftOrderCalculate(input: $input) { calculatedDraftOrder { ${CALC_FIELDS} } userErrors { field message } } }`,
    { input }
  );
  const payload = data?.draftOrderCalculate;
  const errors = payload?.userErrors || [];
  if (errors.length) throw new Error(`draftOrderCalculate rejected: ${errors.map(e => e.message).join('; ')}`);
  return payload?.calculatedDraftOrder;
};

ShopifyAdminClient.prototype.createDraft = async function (input) {
  const data = await this.graphql(
    `mutation BridgeDraftCreate($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { ${DRAFT_FIELDS} } userErrors { field message } } }`,
    { input }
  );
  const payload = data?.draftOrderCreate;
  const errors = payload?.userErrors || [];
  if (errors.length) throw new Error(`draftOrderCreate rejected: ${errors.map(e => e.message).join('; ')}`);
  return normalizeDraft(payload?.draftOrder);
};

ShopifyAdminClient.prototype.getDraft = async function (draftGid) {
  const data = await this.graphql(`query BridgeDraft($id: ID!) { draftOrder(id: $id) { ${DRAFT_FIELDS} } }`, { id: draftGid });
  return data?.draftOrder ? normalizeDraft(data.draftOrder) : null;
};

/** `paymentPending: true` creates the order with financial status "pending" (customer UTR claim awaiting bank verification). */
ShopifyAdminClient.prototype.completeDraft = async function (draftGid, { paymentPending = false } = {}) {
  const data = await this.graphql(
    `mutation BridgeDraftComplete($id: ID!, $paymentPending: Boolean) { draftOrderComplete(id: $id, paymentPending: $paymentPending) { draftOrder { ${DRAFT_FIELDS} } userErrors { field message } } }`,
    { id: draftGid, paymentPending: Boolean(paymentPending) }
  );
  const payload = data?.draftOrderComplete;
  const errors = payload?.userErrors || [];
  if (errors.length) throw new Error(`draftOrderComplete rejected: ${errors.map(e => e.message).join('; ')}`);
  return normalizeDraft(payload?.draftOrder);
};

ShopifyAdminClient.prototype.deleteDraft = async function (draftGid) {
  const data = await this.graphql(
    `mutation BridgeDraftDelete($input: DraftOrderDeleteInput!) { draftOrderDelete(input: $input) { deletedId userErrors { field message } } }`,
    { input: { id: draftGid } }
  );
  const errors = data?.draftOrderDelete?.userErrors || [];
  if (errors.length) throw new Error(`draftOrderDelete rejected: ${errors.map(e => e.message).join('; ')}`);
  return data?.draftOrderDelete?.deletedId || null;
};

export function normalizeDraft(node) {
  if (!node) return null;
  const money = node.totalPriceSet?.shopMoney;
  const order = node.order ? {
    orderGid: node.order.id,
    orderId: String(node.order.legacyResourceId || String(node.order.id).split('/').pop()),
    orderName: node.order.name,
    statusPageUrl: node.order.statusPageUrl || null,
    financialStatus: String(node.order.displayFinancialStatus || '').toLowerCase()
  } : null;
  return {
    draftGid: node.id,
    draftId: String(node.legacyResourceId || String(node.id).split('/').pop()),
    draftName: node.name,
    status: node.status,
    totalPaise: Number(toPaise(String(money?.amount ?? '0'))),
    currency: String(money?.currencyCode || 'INR').toUpperCase(),
    order
  };
}

export function normalizeOrder(node) {
  const outstanding = node.totalOutstandingSet?.shopMoney;
  const total = node.totalPriceSet?.shopMoney;
  const money = outstanding && Number(outstanding.amount) > 0 ? outstanding : total;
  const orderId = String(node.legacyResourceId || String(node.id).split('/').pop());
  return {
    orderId,
    orderGid: node.id,
    orderNumber: Number(String(node.name).replace(/[^0-9]/g, '')),
    orderName: node.name,
    totalPaise: Number(toPaise(String(money?.amount ?? "0"))),
    currency: String(money?.currencyCode || 'INR').toUpperCase(),
    financialStatus: String(node.displayFinancialStatus || '').toLowerCase(),
    gateway: (node.paymentGatewayNames || []).join(','),
    statusUrl: node.statusPageUrl || null,
    email: node.email || null,
    phone: node.phone || null,
    confirmationNumber: node.confirmationNumber || null
  };
}

/** Normalizes an `orders/create` REST webhook payload into the ledger shape. */
export function normalizeWebhookOrder(payload) {
  const money = payload.current_total_price_set?.shop_money || payload.total_price_set?.shop_money;
  const amount = money?.amount ?? payload.current_total_price ?? payload.total_price ?? '0';
  const currency = money?.currency_code || payload.currency || 'INR';
  const gatewayNames = Array.isArray(payload.payment_gateway_names) ? payload.payment_gateway_names : [];
  if (payload.gateway && !gatewayNames.includes(payload.gateway)) gatewayNames.push(payload.gateway);
  return {
    orderId: String(payload.id),
    orderGid: payload.admin_graphql_api_id || `gid://shopify/Order/${payload.id}`,
    orderNumber: Number(payload.order_number ?? payload.number ?? String(payload.name || '').replace(/[^0-9]/g, '')),
    orderName: payload.name || `#${payload.order_number}`,
    totalPaise: Number(toPaise(String(amount))),
    currency: String(currency).toUpperCase(),
    financialStatus: String(payload.financial_status || '').toLowerCase(),
    gateway: gatewayNames.join(','),
    statusUrl: payload.order_status_url || null,
    email: payload.email || payload.contact_email || null,
    phone: payload.phone || payload.customer?.phone || payload.billing_address?.phone || null,
    confirmationNumber: payload.confirmation_number || null
  };
}
