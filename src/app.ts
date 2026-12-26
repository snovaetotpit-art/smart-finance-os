import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { loadConfig, type AppConfig } from './config.js';
import { createAuthRoutes } from './routes/auth.js';
import { createRpcRoutes } from './routes/rpc.js';
import { createWebhookRoutes } from './routes/webhook.js';
import { UserStore } from './services/store.js';

export interface AppDeps {
  config?: AppConfig;
  store?: UserStore;
  fetchImpl?: typeof fetch;
}

function readPublicAsset(fileName: string): string {
  const candidates = [
    path.join(process.cwd(), 'public', fileName),
    path.resolve(import.meta.dirname || '.', '../../public', fileName)
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return '';
}

export function createApp(deps: AppDeps = {}) {
  const config = deps.config || loadConfig();
  const store = deps.store || new UserStore(config.tursoDatabaseUrl, config.tursoAuthToken);
  const fetchImpl = deps.fetchImpl || fetch;

  const app = new Hono();

  app.route('/auth', createAuthRoutes({ config, store, fetchImpl }));
  app.route('/api/telegram', createWebhookRoutes({ config, store, fetchImpl }));
  app.route('/api', createRpcRoutes({ config, store, fetchImpl }));

  app.get('/app.js', (c) => {
    const js = readPublicAsset('app.js');
    if (!js) return c.text('// app.js not found', 404);
    return c.body(js, 200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  });

  app.get('/', (c) => {
    const html = readPublicAsset('index.html');
    if (!html) return c.text('index.html not found', 404);
    return c.html(html);
  });

  return { app, config, store };
}
