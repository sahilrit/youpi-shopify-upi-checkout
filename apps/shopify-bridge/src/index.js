import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShopifyBridgeServer } from './server.js';
import { describeMissingConfig } from './config.js';

// When started directly (not via the supervisor) pick up the repo-root .env.
if (!process.env.SHOPIFY_SHOP_DOMAIN && typeof process.loadEnvFile === 'function') {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (fs.existsSync(rootEnv)) { try { process.loadEnvFile(rootEnv); } catch { /* ignore */ } }
}

export function startShopifyBridge(port = null, options = {}) {
  const bridge = new ShopifyBridgeServer(options);
  const finalPort = port || bridge.config.port;
  const rawServer = bridge.createServer();
  const bindHost = process.env.YOUPI_BIND_HOST || '127.0.0.1';

  return new Promise(resolve => {
    const instance = rawServer.listen(finalPort, bindHost, () => {
      if (bridge.iosRelay?.enabled) { bridge.iosRelay.start(); console.log('[Shopify Bridge] iPhone SMS relay enabled: POST /ios/sms (observer heartbeats every 60s)'); }
      const missing = describeMissingConfig(bridge.config);
      console.log(`[Shopify Bridge] Online at http://localhost:${finalPort} (shop: ${bridge.config.shopDomain || 'not set'})`);
      if (missing.length) console.warn(`[Shopify Bridge] Missing configuration: ${missing.join(', ')} — see docs/SHOPIFY_INTEGRATION.md`);
      resolve({
        server: bridge,
        port: finalPort,
        close: () => new Promise(cb => { instance.close(() => { bridge.close(); cb(); }); })
      });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startShopifyBridge();
}
