#!/usr/bin/env node
/**
 * Installs (or removes) the YOUPI pay-first snippet in a Shopify theme through the Admin API.
 *
 *   node scripts/shopify-theme-install.js            # install into the live (MAIN) theme
 *   node scripts/shopify-theme-install.js --theme gid://shopify/OnlineStoreTheme/123
 *   node scripts/shopify-theme-install.js --uninstall
 *
 * Reads SHOPIFY_* and SHOPIFY_BRIDGE_PUBLIC_URL from .env. Re-run whenever the bridge URL changes.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadBridgeConfig } from '../apps/shopify-bridge/src/config.js';
import { ShopifyAdminClient } from '../apps/shopify-bridge/src/shopify-admin.js';

const rootEnv = fileURLToPath(new URL('../.env', import.meta.url));
if (fs.existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const themeArg = args.includes('--theme') ? args[args.indexOf('--theme') + 1] : null;
const SNIPPET = 'snippets/youpi-pay-first.liquid';
const LAYOUT = 'layout/theme.liquid';
const RENDER_TAG = "{% render 'youpi-pay-first' %}";
const MARK_START = '{%- comment -%}youpi-pay-first:start{%- endcomment -%}';
const MARK_END = '{%- comment -%}youpi-pay-first:end{%- endcomment -%}';

const config = loadBridgeConfig();
if (!uninstall && !/^https:\/\//.test(config.publicUrl)) {
  console.error('✖ SHOPIFY_BRIDGE_PUBLIC_URL must be the public https origin of the bridge.');
  process.exit(2);
}
const client = new ShopifyAdminClient({ shopDomain: config.shopDomain, accessToken: config.adminAccessToken, clientId: config.clientId, clientSecret: config.clientSecret, apiVersion: config.adminApiVersion });
if (!client.enabled) { console.error('✖ Shopify credentials missing in .env'); process.exit(2); }

let themeId = themeArg;
let themeName = '';
if (!themeId) {
  const d = await client.graphql('{ themes(first: 1, roles: [MAIN]) { nodes { id name } } }');
  themeId = d.themes.nodes[0]?.id;
  themeName = d.themes.nodes[0]?.name || '';
}
if (!themeId) { console.error('✖ No live theme found'); process.exit(1); }

const files = await client.graphql(
  'query($id: ID!, $files: [String!]!) { theme(id: $id) { name files(filenames: $files, first: 5) { nodes { filename body { ... on OnlineStoreThemeFileBodyText { content } } } } } }',
  { id: themeId, files: [LAYOUT] }
);
themeName = themeName || files.theme?.name || '';
const layout = files.theme?.files?.nodes?.find(f => f.filename === LAYOUT)?.body?.content;
if (typeof layout !== 'string') { console.error(`✖ ${LAYOUT} not found in theme ${themeId}`); process.exit(1); }

const stripped = layout.replace(new RegExp(`\\n?\\s*${MARK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MARK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'g'), '\n');

if (uninstall) {
  await upsert([{ filename: LAYOUT, body: { type: 'TEXT', value: stripped } }]);
  await client.graphql('mutation($id: ID!, $files: [String!]!) { themeFilesDelete(themeId: $id, files: $files) { deletedThemeFiles { filename } userErrors { message } } }', { id: themeId, files: [SNIPPET] }).catch(e => console.warn('snippet delete skipped:', e.message));
  console.log(`✔ Removed pay-first snippet from theme "${themeName}" (${themeId})`);
  process.exit(0);
}

const pixelId = String(process.env.META_PIXEL_ID || '').replace(/[^0-9]/g, '');
let snippetSrc = fs.readFileSync(fileURLToPath(new URL('../apps/shopify-bridge/theme/youpi-pay-first.liquid', import.meta.url)), 'utf8')
  .replace('__BRIDGE_URL__', config.publicUrl);
if (pixelId) {
  snippetSrc = snippetSrc.replace(/__META_PIXEL_ID__/g, pixelId);
} else {
  // No pixel configured: drop the whole pixel block.
  snippetSrc = snippetSrc.replace(/\{%- comment -%\}youpi-pixel:start\{%- endcomment -%\}[\s\S]*?\{%- comment -%\}youpi-pixel:end\{%- endcomment -%\}\n?/, '');
}
// The snippet goes right after the opening <body> tag, not before </body>: its click/submit
// interceptors are document-level and must be live before the theme's own buy buttons render,
// otherwise a tap on a slow mobile connection (while the rest of the page is still downloading)
// reaches Shopify's native checkout.
const bodyOpen = stripped.match(/<body\b[^>]*>/i);
if (!bodyOpen) { console.error('✖ layout/theme.liquid has no <body> tag'); process.exit(1); }
const patched = stripped.replace(bodyOpen[0], `${bodyOpen[0]}\n    ${MARK_START}\n    ${RENDER_TAG}\n    ${MARK_END}`);

await upsert([
  { filename: SNIPPET, body: { type: 'TEXT', value: snippetSrc } },
  { filename: LAYOUT, body: { type: 'TEXT', value: patched } }
]);
console.log(`✔ Installed pay-first checkout into theme "${themeName}" (${themeId})`);
console.log(`  Checkout buttons now go to ${config.publicUrl}/checkout/start`);

async function upsert(filesInput) {
  const d = await client.graphql(
    'mutation($id: ID!, $files: [OnlineStoreThemeFilesUpsertFileInput!]!) { themeFilesUpsert(themeId: $id, files: $files) { upsertedThemeFiles { filename } userErrors { filename message } } }',
    { id: themeId, files: filesInput }
  );
  const errs = d.themeFilesUpsert?.userErrors || [];
  if (errs.length) { console.error('✖ themeFilesUpsert:', JSON.stringify(errs)); process.exit(1); }
  for (const f of d.themeFilesUpsert.upsertedThemeFiles || []) console.log(`  wrote ${f.filename}`);
}
