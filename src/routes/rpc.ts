import crypto from 'node:crypto';
import { Hono } from 'hono';
import type { AppConfig } from '../config.js';
import { validateTelegramInitData } from '../core/crypto.js';
import { normalizeCurrencyCode } from '../core/currencies.js';
import { GoogleReauthRequiredError, getValidAccessToken } from '../services/google-oauth.js';
import {
  addDebtRecord,
  addGoalRecord,
  appendTransaction,
  deleteTransactionById,
  depositGoalRecord,
  loadDashboardState,
  repayDebtRecord,
  upsertSetting
} from '../services/google-sheets.js';
import type { UserStore } from '../services/store.js';
import { makeOAuthStartUrl } from '../services/telegram.js';

export function createRpcRoutes(deps: {
  config: AppConfig;
  store: UserStore;
  fetchImpl?: typeof fetch;
}) {
  const app = new Hono();
  const fetchImpl = deps.fetchImpl || fetch;

  app.get('/health', async (c) => {
    const dbHealth = await deps.store.healthCheck();
    const rawUrl = deps.config.tursoDatabaseUrl || '';
    let tursoHost = '';
    if (rawUrl.startsWith('libsql://') || rawUrl.startsWith('https://')) {
      try {
        tursoHost = new URL(rawUrl.replace(/^libsql:\/\//, 'https://')).host;
      } catch {
        tursoHost = 'invalid-url';
      }
    }
    const tok = deps.config.tursoAuthToken || '';
    const tursoTokenSha8 = tok
      ? crypto.createHash('sha256').update(tok).digest('hex').slice(0, 8)
      : '';
    return c.json({
      ok: dbHealth.ok,
      service: 'smart-finance-os',
      zeroFinancialDataDb: true,
      dbMode: dbHealth.mode,
      dbOk: dbHealth.ok,
      dbError: dbHealth.error,
      dbErrorDetail: dbHealth.errorDetail,
      tursoHost,
      tursoTokenLen: tok.length,
      tursoTokenJwtParts: tok ? tok.split('.').length : 0,
      tursoTokenSha8,
      googleOAuthConfigured: Boolean(deps.config.googleClientId && deps.config.googleClientSecret),
      ts: new Date().toISOString()
    });
  });

  app.post('/rpc', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const initData = String(c.req.header('x-telegram-init-data') || body.initData || '');
    const auth = validateTelegramInitData(initData, deps.config.botToken);
    if (!auth.valid || !auth.user) {
      return c.json({ success: false, error: auth.error || 'Unauthorized initData' }, 401);
    }

    const tgUser = auth.user;
    const action = String(body.action || 'get_dashboard').trim();

    try {
      const user = await deps.store.upsertUser(
        tgUser.tg_id,
        tgUser.username,
        tgUser.first_name,
        deps.config.adminTelegramId
      );

      if (!user.spreadsheet_id || !user.enc_refresh_token) {
        return c.json({
          success: true,
          data: {
            connected: false,
            authUrl: makeOAuthStartUrl(tgUser.tg_id, deps.config),
            user: { tg_id: user.tg_id, first_name: user.first_name, username: user.username }
          }
        });
      }

      const token = await getValidAccessToken(user.tg_id, deps.store, deps.config, fetchImpl);
      const ssId = user.spreadsheet_id;

      if (action === 'get_dashboard') {
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'add_tx') {
        const kind = String(body.tx_kind || 'expense') === 'income' ? 'income' : 'expense';
        const amount = Math.abs(Number(body.amount || 0));
        if (!Number.isFinite(amount) || amount <= 0) {
          return c.json({ success: false, error: 'Сумма должна быть больше 0' }, 400);
        }
        await appendTransaction(
          token,
          ssId,
          {
            kind,
            amount,
            currency: String(body.currency || user.primary_currency),
            category: String(body.category || (kind === 'income' ? 'Доход' : 'Разное')),
            comment: String(body.comment || body.category || ''),
            source: 'MiniApp'
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'delete_tx' || action === 'undo_tx') {
        const txId = body.tx_id ? String(body.tx_id) : undefined;
        const del = await deleteTransactionById(token, ssId, txId, fetchImpl);
        if (!del.success) {
          return c.json({ success: false, error: del.error }, 404);
        }
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, deleted: del, data });
      }

      if (action === 'set_balance') {
        const amount = Number(body.amount ?? -1);
        if (!Number.isFinite(amount) || amount < 0) {
          return c.json({ success: false, error: 'Некорректная сумма баланса' }, 400);
        }
        await appendTransaction(
          token,
          ssId,
          {
            kind: 'balance_set',
            amount,
            currency: String(body.currency || user.primary_currency),
            category: 'Установка баланса',
            comment: String(body.comment || 'Установка баланса (MiniApp)'),
            source: 'MiniApp'
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'set_horizon_date') {
        const tDate = String(body.target_date || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tDate)) {
          return c.json({ success: false, error: 'Формат даты YYYY-MM-DD' }, 400);
        }
        await upsertSetting(token, ssId, 'TARGET_DATE', tDate, 'Целевая дата горизонта', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'set_model') {
        const model = String(body.model || '70/20/10').trim();
        await upsertSetting(token, ssId, 'ACTIVE_BUDGET_MODEL', model, 'Активная формула распределения', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'set_primary_currency') {
        const cur = normalizeCurrencyCode(String(body.currency || 'VND'), 'VND');
        await deps.store.setUserCurrency(user.tg_id, cur);
        await upsertSetting(token, ssId, 'PRIMARY_CURRENCY', cur, 'Основная валюта отображения', fetchImpl);
        const data = await loadDashboardState(token, ssId, cur, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'save_limits') {
        await upsertSetting(token, ssId, 'BUDGET_LIMITS_JSON', JSON.stringify(body.limits || {}), 'Месячные лимиты категорий', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'save_cashflow') {
        await upsertSetting(token, ssId, 'CASHFLOW_JSON', JSON.stringify(body.cashflow || { incomes: [], expenses: [] }), 'План доходов и расходов', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'save_accounts') {
        const accounts = Array.isArray(body.accounts) ? body.accounts : [];
        await upsertSetting(token, ssId, 'ACCOUNTS_JSON', JSON.stringify(accounts), 'Счета и корзины', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'save_rates') {
        await upsertSetting(token, ssId, 'RATES_JSON', JSON.stringify(body.rates || {}), 'Ручные оверрайды курсов к USD', fetchImpl);
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'add_goal') {
        await addGoalRecord(
          token,
          ssId,
          {
            name: String(body.name || 'Цель'),
            target: Number(body.target || 0),
            currency: String(body.currency || user.primary_currency),
            deadline: String(body.deadline || ''),
            sharePct: Number(body.sharePct || 10)
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'deposit_goal') {
        await depositGoalRecord(
          token,
          ssId,
          {
            goalId: body.goal_id ? String(body.goal_id) : undefined,
            goalName: body.goal_name ? String(body.goal_name) : undefined,
            amount: Math.abs(Number(body.amount || 0)),
            currency: String(body.currency || user.primary_currency)
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'add_debt') {
        await addDebtRecord(
          token,
          ssId,
          {
            debtType: String(body.debt_type) === 'lend' ? 'lend' : 'borrow',
            counterparty: String(body.counterparty || 'Контрагент'),
            amount: Math.abs(Number(body.amount || 0)),
            currency: String(body.currency || user.primary_currency),
            dueDate: String(body.due_date || ''),
            note: String(body.note || '')
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      if (action === 'repay_debt') {
        await repayDebtRecord(
          token,
          ssId,
          {
            debtId: body.debt_id ? String(body.debt_id) : undefined,
            counterparty: body.counterparty ? String(body.counterparty) : undefined,
            direction: String(body.direction) === 'in' ? 'in' : 'out',
            amount: Math.abs(Number(body.amount || 0)),
            currency: String(body.currency || user.primary_currency)
          },
          fetchImpl
        );
        const data = await loadDashboardState(token, ssId, user.primary_currency, fetchImpl);
        return c.json({ success: true, data });
      }

      return c.json({ success: false, error: `Unknown action: ${action}` }, 400);
    } catch (e) {
      if (e instanceof GoogleReauthRequiredError) {
        return c.json({
          success: true,
          data: {
            connected: false,
            reauthRequired: true,
            error: e.message,
            authUrl: makeOAuthStartUrl(tgUser.tg_id, deps.config)
          }
        });
      }
      return c.json({ success: false, error: (e as Error).message }, 500);
    }
  });

  return app;
}
