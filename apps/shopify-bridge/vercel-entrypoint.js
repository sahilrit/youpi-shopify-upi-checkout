import { ShopifyBridgeServer } from './src/server.js';

const bridge = new ShopifyBridgeServer({
  youpiApiUrl: process.env.PAYMENT_API_URL || process.env.PAYMENT_API_INTERNAL_URL
});
const server = bridge.createServer();

export default function handler(req, res) {
  return server.emit('request', req, res);
}
