import { Hono } from 'hono';
import type { AppConfig } from '../config.js';
import { constantTimeEqual } from '../core/crypto.js';
import type { UserStore } from '../services/store.js';
import { handleTelegramUpdate } from '../services/telegram.js';

export function createWebhookRoutes(deps: {
  config: AppConfig;
  store: UserStore;
  fetchImpl?: typeof fetch;
}) {
  const app = new Hono();

  app.post('/webhook', async (c) => {
    if (deps.config.webhookSecret) {
      const hdr = c.req.header('x-telegram-bot-api-secret-token') || '';
      if (!constantTimeEqual(hdr, deps.config.webhookSecret)) {
        return c.json({ ok: false, error: 'Unauthorized webhook secret' }, 401);
      }
    }

    const update = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    await handleTelegramUpdate(update, {
      config: deps.config,
      store: deps.store,
      fetchImpl: deps.fetchImpl
    });
    return c.json({ ok: true });
  });

  return app;
}
