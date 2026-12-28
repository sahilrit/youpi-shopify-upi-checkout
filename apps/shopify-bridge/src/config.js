/**
 * Environment-driven configuration for the Shopify bridge.
 * Every value can be overridden per-instance in tests through the `overrides` argument.
 */
export function loadBridgeConfig(overrides = {}) {
  const env = process.env;
  const shopDomain = String(overrides.shopDomain ?? env.SHOPIFY_SHOP_DOMAIN ?? '').trim().toLowerCase();
  const gatewayNames = String(overrides.gatewayNames ?? env.SHOPIFY_UPI_GATEWAY_NAMES ?? 'manual,upi')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const markPaidOn = String(overrides.markPaidOn ?? env.SHOPIFY_MARK_PAID_ON ?? 'RECONCILED')
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  const completeDraftOn = String(overrides.completeDraftOn ?? env.SHOPIFY_COMPLETE_DRAFT_ON ?? 'OBSERVED_SUCCESS,RECONCILED')
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

  return {
    port: Number(overrides.port ?? env.SHOPIFY_BRIDGE_PORT ?? 6200),
    publicUrl: String(overrides.publicUrl ?? env.SHOPIFY_BRIDGE_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    shopDomain,
    adminApiVersion: String(overrides.adminApiVersion ?? env.SHOPIFY_ADMIN_API_VERSION ?? '2026-10'),
    adminAccessToken: String(overrides.adminAccessToken ?? env.SHOPIFY_ADMIN_ACCESS_TOKEN ?? ''),
    clientId: String(overrides.clientId ?? env.SHOPIFY_CLIENT_ID ?? ''),
    clientSecret: String(overrides.clientSecret ?? env.SHOPIFY_CLIENT_SECRET ?? ''),
    adminApiBase: overrides.adminApiBase ?? env.SHOPIFY_ADMIN_API_BASE ?? null,
    webhookSecret: String(overrides.webhookSecret ?? env.SHOPIFY_WEBHOOK_SECRET ?? ''),
    gatewayNames,
    markPaidOn,
    completeDraftOn,
    storeUrl: String(overrides.storeUrl ?? env.SHOPIFY_STORE_URL ?? (shopDomain ? `https://${shopDomain}` : '')).replace(/\/+$/, ''),
    countryCode: String(overrides.countryCode ?? env.SHOPIFY_CHECKOUT_COUNTRY ?? 'IN').toUpperCase(),
    requireConfirmationCode: String(overrides.requireConfirmationCode ?? env.SHOPIFY_REQUIRE_CONFIRMATION_CODE ?? 'false') === 'true',
    youpi: {
      apiUrl: String(overrides.youpiApiUrl ?? env.PAYMENT_API_URL ?? env.BASE_PAYMENT_API_URL ?? 'http://localhost:6100'),
      merchantId: String(overrides.youpiMerchantId ?? env.YOUPI_MERCHANT_ID ?? ''),
      apiKey: String(overrides.youpiApiKey ?? env.YOUPI_MERCHANT_API_KEY ?? ''),
      webhookSecret: String(overrides.youpiWebhookSecret ?? env.YOUPI_WEBHOOK_SECRET ?? '')
    },
    ledgerPath: String(overrides.ledgerPath ?? env.SHOPIFY_BRIDGE_DB_PATH ?? './data/shopify_bridge.sqlite'),
    iosRelaySecret: String(overrides.iosRelaySecret ?? env.IOS_RELAY_SECRET ?? ''),
    metaPixelId: String(overrides.metaPixelId ?? env.META_PIXEL_ID ?? '').replace(/[^0-9]/g, ''),
    observerEnrollmentSecret: String(overrides.observerEnrollmentSecret ?? env.ANDROID_ENROLLMENT_SECRET ?? ''),
    brandName: String(overrides.brandName ?? env.DEFAULT_APP_NAME ?? 'UPI Checkout'),
    // Pay-first form branding: store logo in the header, "Free" shipping shown up front when the
    // store ships free, and a reassurance line under the Pay button. All optional.
    brandLogoUrl: String(overrides.brandLogoUrl ?? env.SHOPIFY_BRAND_LOGO_URL ?? '').trim(),
    freeShipping: String(overrides.freeShipping ?? env.SHOPIFY_FREE_SHIPPING ?? 'false') === 'true',
    trustLine: String(overrides.trustLine ?? env.SHOPIFY_CHECKOUT_TRUST_LINE ?? '').trim()
  };
}

export function describeMissingConfig(config) {
  const missing = [];
  if (!config.shopDomain) missing.push('SHOPIFY_SHOP_DOMAIN');
  if (!config.webhookSecret) missing.push('SHOPIFY_WEBHOOK_SECRET');
  if (!config.adminAccessToken && !(config.clientId && config.clientSecret)) missing.push('SHOPIFY_ADMIN_ACCESS_TOKEN or SHOPIFY_CLIENT_ID+SHOPIFY_CLIENT_SECRET');
  if (!config.youpi.merchantId) missing.push('YOUPI_MERCHANT_ID');
  if (!config.youpi.apiKey) missing.push('YOUPI_MERCHANT_API_KEY');
  if (!config.youpi.webhookSecret) missing.push('YOUPI_WEBHOOK_SECRET');
  return missing;
}
