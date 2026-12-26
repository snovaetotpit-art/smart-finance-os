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

  app.get('/privacy', (c) => {
    return c.html(`<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy Policy - Smart Finance OS</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#111}h1{font-size:1.5rem}</style></head>
<body>
<h1>Privacy Policy - Smart Finance OS</h1>
<p>Smart Finance OS is a personal finance Telegram bot and Mini App operating on a Zero-Financial-Data architecture.</p>
<ul>
  <li><strong>Your Data Stays Yours:</strong> All transactions, balances, categories, debts, and savings goals are stored exclusively in your own Google Spreadsheet inside your Google Drive.</li>
  <li><strong>Google OAuth Scope:</strong> We request only <code>https://www.googleapis.com/auth/drive.file</code> so the app can create and update only its own spreadsheet and never access your other Drive files.</li>
  <li><strong>Server Storage:</strong> Our server stores only your Telegram user ID, your spreadsheet ID, and AES-256-GCM encrypted OAuth tokens strictly to sync your entries.</li>
  <li><strong>Contact:</strong> snova.etot.pit@gmail.com</li>
</ul>
</body>
</html>`);
  });

  app.get('/terms', (c) => {
    return c.html(`<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Terms of Service - Smart Finance OS</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#111}h1{font-size:1.5rem}</style></head>
<body>
<h1>Terms of Service - Smart Finance OS</h1>
<p>Smart Finance OS is provided as-is for personal financial tracking using your own Google Sheets account. You may revoke access at any time in your Google Account permissions.</p>
<p>Contact: snova.etot.pit@gmail.com</p>
</body>
</html>`);
  });

  app.get('/', (c) => {
    const html = readPublicAsset('index.html');
    if (!html) return c.text('index.html not found', 404);
    return c.html(html);
  });

  return { app, config, store };
}
