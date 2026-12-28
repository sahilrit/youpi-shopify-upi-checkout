import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadBridgeConfig, describeMissingConfig } from './config.js';
import { ShopifyAdminClient } from './shopify-admin.js';

const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
if (fs.existsSync(rootEnv) && typeof process.loadEnvFile === 'function') process.loadEnvFile(rootEnv);

const config = loadBridgeConfig();
const missing = describeMissingConfig(config);
const placeholders = Object.entries({
  SHOPIFY_WEBHOOK_SECRET: config.webhookSecret,
  SHOPIFY_CLIENT_SECRET: config.clientSecret,
  SHOPIFY_ADMIN_ACCESS_TOKEN: config.adminAccessToken
}).filter(([, v]) => /^PASTE_/.test(v)).map(([k]) => k);

if (missing.length || placeholders.length) {
  console.error(`✖ Bridge configuration incomplete. Missing: ${[...missing, ...placeholders].join(', ')}`);
  process.exit(2);
}

const client = new ShopifyAdminClient({
  shopDomain: config.shopDomain,
  accessToken: config.adminAccessToken,
  clientId: config.clientId,
  clientSecret: config.clientSecret,
  apiVersion: config.adminApiVersion,
  apiBase: config.adminApiBase
});

try {
  const data = await client.graphql('{ shop { name myshopifyDomain currencyCode } currentAppInstallation { accessScopes { handle } } }');
  const scopes = (data.currentAppInstallation?.accessScopes || []).map(s => s.handle);
  console.log(`✔ Shopify Admin API OK: ${data.shop.name} (${data.shop.myshopifyDomain}, ${data.shop.currencyCode})`);
  console.log(`  Scopes granted: ${scopes.join(', ') || 'none reported'}`);
  for (const need of ['read_orders', 'write_orders']) {
    if (!scopes.includes(need)) console.warn(`  ⚠ scope ${need} is not granted; marking orders paid will fail.`);
  }
} catch (err) {
  console.error(`✖ Shopify Admin API check failed: ${err.message}`);
  process.exit(1);
}
