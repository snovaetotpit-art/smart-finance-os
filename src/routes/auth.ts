import crypto from 'node:crypto';
import { Hono } from 'hono';
import type { AppConfig } from '../config.js';
import { constantTimeEqual, encryptToken, signHmacHex } from '../core/crypto.js';
import { buildGoogleAuthUrl, exchangeCodeForTokens } from '../services/google-oauth.js';
import { createUserSpreadsheet } from '../services/google-sheets.js';
import type { UserStore } from '../services/store.js';
import { escHtml, tgApi, tgSendMessage } from '../services/telegram.js';

export function createAuthRoutes(deps: {
  config: AppConfig;
  store: UserStore;
  fetchImpl?: typeof fetch;
}) {
  const app = new Hono();
  const fetchImpl = deps.fetchImpl || fetch;

  app.get('/google/start', async (c) => {
    if (!deps.config.googleClientId || !deps.config.googleClientSecret) {
      return c.html('<h3>Google OAuth не настроен на сервере (отсутствуют GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)</h3>', 500);
    }
    const tgId = String(c.req.query('tg_id') || '').trim();
    const sig = String(c.req.query('sig') || '').trim();
    if (!tgId || !sig) {
      return c.html('<h3>Отсутствует tg_id или подпись</h3>', 400);
    }
    const expected = signHmacHex(`oauth:${tgId}`, deps.config.tokenEncryptionKey);
    if (!constantTimeEqual(expected, sig)) {
      return c.html('<h3>Недействительная подпись ссылки</h3>', 403);
    }
    try {
      const state = crypto.randomBytes(24).toString('hex');
      await deps.store.saveOAuthState(state, tgId, 600);
      const url = buildGoogleAuthUrl(state, deps.config);
      return c.redirect(url, 302);
    } catch (e) {
      return c.html(`<h3>Ошибка инициализации OAuth: ${escHtml((e as Error).message)}</h3>`, 500);
    }
  });

  app.get('/google/callback', async (c) => {
    const err = c.req.query('error');
    if (err) {
      return c.html(`<h3>Авторизация отменена: ${escHtml(err)}</h3>`, 400);
    }
    const code = String(c.req.query('code') || '').trim();
    const state = String(c.req.query('state') || '').trim();
    if (!code || !state) {
      return c.html('<h3>Некорректный callback от Google</h3>', 400);
    }

    const tgId = await deps.store.popOAuthState(state);
    if (!tgId) {
      return c.html('<h3>Срок действия OAuth-сессии истёк. Вернитесь в Telegram и нажмите кнопку заново.</h3>', 400);
    }

    try {
      const tokens = await exchangeCodeForTokens(code, deps.config, fetchImpl);
      const now = Math.floor(Date.now() / 1000);
      const encAccess = encryptToken(tokens.access_token, deps.config.tokenEncryptionKey);
      const encRefresh = tokens.refresh_token
        ? encryptToken(tokens.refresh_token, deps.config.tokenEncryptionKey)
        : null;
      await deps.store.setUserTokens(tgId, encRefresh, encAccess, now + Number(tokens.expires_in || 3600));

      let user = await deps.store.getUser(tgId);
      if (!user) {
        user = await deps.store.upsertUser(tgId, '', 'Друг', deps.config.adminTelegramId);
      }

      let ssId = user.spreadsheet_id;
      if (!ssId) {
        ssId = await createUserSpreadsheet(
          tokens.access_token,
          'Smart Finance OS — Личный капитал',
          user.primary_currency || 'VND',
          fetchImpl
        );
        await deps.store.setUserSpreadsheet(tgId, ssId);
      }

      const sheetUrl = `https://docs.google.com/spreadsheets/d/${ssId}/edit`;
      if (deps.config.botToken) {
        await tgApi(
          'setChatMenuButton',
          {
            chat_id: Number(tgId),
            menu_button: {
              type: 'web_app',
              text: '📊 Дашборд',
              web_app: { url: deps.config.appBaseUrl }
            }
          },
          deps.config.botToken,
          fetchImpl
        );
        await tgSendMessage(
          tgId,
          `🎉 <b>Google Диск подключён!</b>\n\nВаша приватная таблица создана: <a href="${sheetUrl}">Открыть таблицу</a>\n🔒 Доступ есть только у вас.\n\nПопробуйте: <code>Кофе 2500 драм</code> или <code>Обед 18 евро</code>.`,
          deps.config.botToken,
          {
            inline_keyboard: [
              [{ text: '📊 Открыть Дашборд', web_app: { url: deps.config.appBaseUrl } }],
              [{ text: '📑 Открыть Google Таблицу', url: sheetUrl }]
            ]
          },
          fetchImpl
        );
      }

      return c.html(`<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Smart Finance OS</title></head>
<body style="font-family:-apple-system,sans-serif;background:#090d16;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="max-width:420px;background:#111827;border:1px solid rgba(255,255,255,.1);border-radius:20px;padding:28px;text-align:center;">
    <div style="font-size:42px;">🎉</div>
    <h2 style="margin:12px 0 8px;">Google Диск подключён!</h2>
    <p style="color:#94a3b8;font-size:14px;line-height:1.5;">Ваша приватная таблица Smart Finance OS создана. Можете вернуться в Telegram.</p>
    <a href="${sheetUrl}" target="_blank" style="display:inline-block;margin-top:16px;padding:12px 20px;background:#10b981;color:#052e16;font-weight:700;text-decoration:none;border-radius:12px;">Открыть таблицу</a>
  </div>
</body>
</html>`);
    } catch (e) {
      return c.html(`<h3>Ошибка OAuth: ${escHtml((e as Error).message)}</h3>`, 500);
    }
  });

  return app;
}
