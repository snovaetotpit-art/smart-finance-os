import crypto from 'node:crypto';
import type { AppConfig } from '../config.js';
import { BUDGET_MODELS, calculateIncomeAllocation } from '../core/budget.js';
import { signHmacHex } from '../core/crypto.js';
import { convertCurrency, formatMoney, normalizeCurrencyCode } from '../core/currencies.js';
import { buildQuickExpenseFallback, tryQuickParse, type ParsedOperation } from '../core/parser.js';
import { callGeminiJson, parseVoiceWithCascade } from './gemini.js';
import { GoogleReauthRequiredError, getValidAccessToken } from './google-oauth.js';
import {
  addDebtRecord,
  appendTransaction,
  deleteTransactionById,
  depositGoalRecord,
  loadDashboardState,
  repayDebtRecord,
  upsertSetting
} from './google-sheets.js';
import type { UserStore } from './store.js';

export interface TelegramDeps {
  config: AppConfig;
  store: UserStore;
  fetchImpl?: typeof fetch;
}

export function escHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function makeOAuthStartUrl(tgId: string, config: AppConfig): string {
  const sig = signHmacHex(`oauth:${tgId}`, config.tokenEncryptionKey);
  return `${config.appBaseUrl}/auth/google/start?tg_id=${encodeURIComponent(tgId)}&sig=${sig}`;
}

export async function tgApi(
  method: string,
  payload: Record<string, unknown>,
  botToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; result?: unknown; description?: string }> {
  if (!botToken) return { ok: false, description: 'BOT_TOKEN missing' };
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
    if (!json.ok) {
      console.error(`[tgApi] ${method} failed:`, json.description || res.status);
    }
    return json;
  } catch (e) {
    return { ok: false, description: (e as Error).message };
  }
}

export function tgSendMessage(
  chatId: number | string,
  text: string,
  botToken: string,
  replyMarkup?: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch
) {
  const p: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) p.reply_markup = replyMarkup;
  return tgApi('sendMessage', p, botToken, fetchImpl);
}

async function downloadTgFileBase64(
  fileId: string,
  botToken: string,
  defaultMime: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ base64: string; mimeType: string }> {
  const info = (await tgApi('getFile', { file_id: fileId }, botToken, fetchImpl)) as {
    ok: boolean;
    result?: { file_path?: string; file_size?: number };
  };
  if (!info.ok || !info.result?.file_path) {
    throw new Error('Не удалось получить файл из Telegram');
  }
  if (info.result.file_size && info.result.file_size > 19 * 1024 * 1024) {
    throw new Error('Файл превышает лимит 19 МБ');
  }
  const fp = info.result.file_path;
  const dl = await fetchImpl(`https://api.telegram.org/file/bot${botToken}/${fp}`);
  if (!dl.ok) {
    throw new Error(`Ошибка скачивания файла: HTTP ${dl.status}`);
  }
  const buf = Buffer.from(await dl.arrayBuffer());
  if (buf.length > 19 * 1024 * 1024) {
    throw new Error('Файл превышает лимит 19 МБ');
  }
  const low = fp.toLowerCase();
  let mime = defaultMime || 'audio/ogg';
  if (low.endsWith('.oga') || low.endsWith('.ogg')) mime = 'audio/ogg';
  else if (low.endsWith('.mp3')) mime = 'audio/mpeg';
  else if (low.endsWith('.m4a') || low.endsWith('.mp4')) mime = 'audio/mp4';
  else if (low.endsWith('.wav')) mime = 'audio/wav';
  else if (low.endsWith('.jpg') || low.endsWith('.jpeg')) mime = 'image/jpeg';
  else if (low.endsWith('.png')) mime = 'image/png';
  else if (low.endsWith('.webp')) mime = 'image/webp';
  return { base64: buf.toString('base64'), mimeType: mime };
}

function connectDriveKeyboard(tgId: string, config: AppConfig) {
  return {
    inline_keyboard: [
      [{ text: '🔐 Подключить Google Диск', url: makeOAuthStartUrl(tgId, config) }],
      [{ text: '📊 Открыть Дашборд', web_app: { url: config.appBaseUrl } }]
    ]
  };
}

export async function handleTelegramUpdate(update: Record<string, unknown>, deps: TelegramDeps): Promise<void> {
  const { config, store } = deps;
  const fetchImpl = deps.fetchImpl || fetch;

  if (update.update_id !== undefined) {
    const fresh = await store.claimDedupKey(`upd:${update.update_id}`, 21600);
    if (!fresh) return;
  }

  try {
    if (update.callback_query) {
      await handleCallback(update.callback_query as Record<string, unknown>, config, store, fetchImpl);
      return;
    }
    if (update.message) {
      await handleMessage(update.message as Record<string, unknown>, config, store, fetchImpl);
    }
  } catch (err) {
    const msg = update.message as { chat?: { id?: number } } | undefined;
    const cb = update.callback_query as { from?: { id?: number } } | undefined;
    const cid = msg?.chat?.id || cb?.from?.id;
    if (cid) {
      await tgSendMessage(cid, `⚠️ <b>Ошибка:</b> ${escHtml((err as Error).message)}`, config.botToken, undefined, fetchImpl);
    }
  }
}

async function handleCallback(
  cb: Record<string, unknown>,
  config: AppConfig,
  store: UserStore,
  fetchImpl: typeof fetch
) {
  const cbId = String(cb.id || '');
  const from = (cb.from || {}) as { id?: number };
  const uid = String(from.id || '');
  const data = String(cb.data || '');
  const msg = (cb.message || {}) as { chat?: { id?: number } };
  const chatId = msg.chat?.id || Number(uid);
  const user = await store.getUser(uid);
  const dashKb = { inline_keyboard: [[{ text: '📊 Открыть Дашборд', web_app: { url: config.appBaseUrl } }]] };

  if (data === 'menu_balance' && user?.spreadsheet_id) {
    try {
      const token = await getValidAccessToken(uid, store, config, fetchImpl);
      const st = await loadDashboardState(token, user.spreadsheet_id, user.primary_currency, fetchImpl);
      const lines = Object.entries(st.balances)
        .filter(([, v]) => Math.abs(v) > 0.0001)
        .map(([k, v]) => `• <b>${k}:</b> ${formatMoney(v, k)}`)
        .join('\n') || '• <i>Кошельки пусты</i>';
      await tgSendMessage(
        chatId,
        `💼 <b>Актуальный баланс</b>\n━━━━━━━━━━━━━━━━━━\n${lines}\n━━━━━━━━━━━━━━━━━━\n≈ ${formatMoney(st.totals.RUB, 'RUB')} • ${formatMoney(st.totals.USD, 'USD')} • ${formatMoney(st.totals.EUR, 'EUR')} • ${formatMoney(st.totals.AMD, 'AMD')}`,
        config.botToken,
        dashKb,
        fetchImpl
      );
    } catch (e) {
      if (e instanceof GoogleReauthRequiredError) {
        await tgSendMessage(chatId, `🔐 ${escHtml(e.message)}`, config.botToken, connectDriveKeyboard(uid, config), fetchImpl);
      }
    }
    await tgApi('answerCallbackQuery', { callback_query_id: cbId }, config.botToken, fetchImpl);
    return;
  }

  if (data === 'menu_budget') {
    await tgSendMessage(
      chatId,
      '⚙️ <b>Выберите модель распределения бюджета:</b>',
      config.botToken,
      {
        inline_keyboard: [
          [{ text: '70/20/10 (Сбалансированная)', callback_data: 'set_model:70/20/10' }],
          [{ text: '50/30/20 (Уоррен)', callback_data: 'set_model:50/30/20' }],
          [{ text: '60/20/20 (Устойчивый рост)', callback_data: 'set_model:60/20/20' }],
          [{ text: '80/20 (Сначала заплати себе)', callback_data: 'set_model:80/20' }],
          [{ text: '6 кувшинов (Экер)', callback_data: 'set_model:jars' }]
        ]
      },
      fetchImpl
    );
    await tgApi('answerCallbackQuery', { callback_query_id: cbId }, config.botToken, fetchImpl);
    return;
  }

  if (data.startsWith('set_model:') && user?.spreadsheet_id) {
    const model = data.slice('set_model:'.length);
    const token = await getValidAccessToken(uid, store, config, fetchImpl);
    await upsertSetting(token, user.spreadsheet_id, 'ACTIVE_BUDGET_MODEL', model, 'Активная модель бюджета', fetchImpl);
    await tgApi('answerCallbackQuery', { callback_query_id: cbId, text: `Модель ${model} выбрана` }, config.botToken, fetchImpl);
    await tgSendMessage(chatId, `✅ Активная модель бюджета: <b>${escHtml(BUDGET_MODELS[model]?.name || model)}</b>`, config.botToken, dashKb, fetchImpl);
    return;
  }

  if (data.startsWith('undo_tx:') && user?.spreadsheet_id) {
    const txId = data.slice('undo_tx:'.length);
    const token = await getValidAccessToken(uid, store, config, fetchImpl);
    const res = await deleteTransactionById(token, user.spreadsheet_id, txId, fetchImpl);
    if (res.success) {
      await tgApi('answerCallbackQuery', { callback_query_id: cbId, text: 'Операция отменена' }, config.botToken, fetchImpl);
      await tgSendMessage(
        chatId,
        `🗑 <b>Запись #${escHtml(res.deletedId)} удалена</b> (${res.type} ${formatMoney(res.amount, res.currency)}).\n💼 Баланс ${res.currency}: <b>${formatMoney(res.balances[res.currency] || 0, res.currency)}</b>`,
        config.botToken,
        dashKb,
        fetchImpl
      );
    } else {
      await tgApi('answerCallbackQuery', { callback_query_id: cbId, text: res.error, show_alert: true }, config.botToken, fetchImpl);
    }
    return;
  }

  if (data.startsWith('repay_loan:') && user?.spreadsheet_id) {
    const debtId = data.slice('repay_loan:'.length);
    const token = await getValidAccessToken(uid, store, config, fetchImpl);
    const st = await loadDashboardState(token, user.spreadsheet_id, user.primary_currency, fetchImpl);
    const d = st.debts.find((x) => x.id === debtId);
    if (d && d.remaining > 0) {
      const rep = await repayDebtRecord(token, user.spreadsheet_id, { debtId, amount: d.remaining, currency: d.currency }, fetchImpl);
      await tgSendMessage(
        chatId,
        `✅ <b>Долг #${escHtml(debtId)} закрыт:</b> ${formatMoney(d.remaining, d.currency)} (${escHtml(d.counterparty)})`,
        config.botToken,
        dashKb,
        fetchImpl
      );
      await tgApi('answerCallbackQuery', { callback_query_id: cbId, text: `Статус: ${rep.status}` }, config.botToken, fetchImpl);
      return;
    }
  }

  if (uid === config.adminTelegramId && (data.startsWith('admin_grant:') || data.startsWith('admin_revoke:'))) {
    const isGrant = data.startsWith('admin_grant:');
    const targetId = data.split(':')[1];
    await store.setUserTariff(targetId, isGrant ? 'pro' : 'free');
    await tgApi('answerCallbackQuery', { callback_query_id: cbId, text: isGrant ? 'PRO выдан' : 'PRO снят' }, config.botToken, fetchImpl);
    await tgSendMessage(chatId, `✅ Тариф <code>${escHtml(targetId)}</code>: <b>${isGrant ? 'PRO' : 'Free'}</b>`, config.botToken, undefined, fetchImpl);
    return;
  }

  await tgApi('answerCallbackQuery', { callback_query_id: cbId }, config.botToken, fetchImpl);
}

async function handleMessage(
  msg: Record<string, unknown>,
  config: AppConfig,
  store: UserStore,
  fetchImpl: typeof fetch
) {
  const chat = (msg.chat || {}) as { id?: number };
  const from = (msg.from || {}) as { id?: number; username?: string; first_name?: string };
  const chatId = chat.id || from.id || 0;
  const uid = String(from.id || chatId);
  const text = String(msg.text || '').trim();
  const isVoice = Boolean(msg.voice || msg.audio);
  const doc = msg.document as { file_id?: string; mime_type?: string } | undefined;
  const isImageDoc = Boolean(doc && /^image\//i.test(doc.mime_type || ''));
  const photos = msg.photo as Array<{ file_id: string; width?: number }> | undefined;

  await tgApi('sendChatAction', { chat_id: chatId, action: isVoice ? 'record_voice' : 'typing' }, config.botToken, fetchImpl);

  const user = await store.upsertUser(uid, from.username || '', from.first_name || 'Друг', config.adminTelegramId);
  const cmd = text.startsWith('/') ? text.split(/\s+/)[0].toLowerCase().replace(/@[a-z0-9_]+$/i, '') : '';

  if (cmd === '/connect') {
    await tgSendMessage(
      chatId,
      '🔐 <b>Подключение личного Google Диска</b>\nНажмите кнопку ниже — после входа в Google бот сам создаст приватную таблицу в вашем аккаунте.',
      config.botToken,
      connectDriveKeyboard(uid, config),
      fetchImpl
    );
    return;
  }

  if (cmd === '/start' || cmd === '/menu') {
    if (!user.spreadsheet_id || !user.enc_refresh_token) {
      await tgSendMessage(
        chatId,
        `👋 <b>Привет, ${escHtml(user.first_name)}!</b>\n\nЯ — <b>Smart Finance OS</b>.\n🔒 Мы <b>не храним</b> ваши транзакции, балансы и долги на сервере — всё живёт только в вашей приватной Google Таблице.\n\nНажмите кнопку ниже, чтобы подключить Google Диск в 2 клика:`,
        config.botToken,
        connectDriveKeyboard(uid, config),
        fetchImpl
      );
      return;
    }
    await tgSendMessage(
      chatId,
      `✨ <b>Smart Finance OS активен!</b>\n\n💡 Надиктуйте голосовое, отправьте фото чека или напишите:\n• <code>Кофе 2500 драм</code> / <code>Обед 18 евро</code>\n• <code>Мне пришло 15 миллионов донгов</code>\n• <code>Вернул долг Питу 10к</code>\n• <code>/undo</code> — отменить последнюю запись`,
      config.botToken,
      {
        inline_keyboard: [
          [{ text: '📊 Открыть Дашборд', web_app: { url: config.appBaseUrl } }],
          [{ text: '💰 Баланс', callback_data: 'menu_balance' }, { text: '📑 Моя таблица', url: `https://docs.google.com/spreadsheets/d/${user.spreadsheet_id}/edit` }],
          [{ text: '⚙️ Модель бюджета', callback_data: 'menu_budget' }]
        ]
      },
      fetchImpl
    );
    return;
  }

  if (cmd === '/admin' || cmd === '/grant' || cmd === '/revoke') {
    if (uid !== config.adminTelegramId) return;
    if (cmd === '/grant' || cmd === '/revoke') {
      const q = text.split(/\s+/)[1] || '';
      const target = await store.findUserByQuery(q);
      if (!target) {
        await tgSendMessage(chatId, '⚠️ Пользователь не найден.', config.botToken, undefined, fetchImpl);
        return;
      }
      await store.setUserTariff(target.tg_id, cmd === '/grant' ? 'pro' : 'free');
      await tgSendMessage(chatId, `✅ Тариф <code>${escHtml(target.tg_id)}</code> обновлён.`, config.botToken, undefined, fetchImpl);
      return;
    }
    const users = await store.listUsers();
    const lines = users.slice(0, 15).map((u) => `• <code>${u.tg_id}</code> @${escHtml(u.username || u.first_name)} (${u.tariff}) ${u.spreadsheet_id ? '📑' : '⏳'}`).join('\n');
    await tgSendMessage(chatId, `👑 <b>Пользователи (${users.length}):</b>\n${lines}`, config.botToken, undefined, fetchImpl);
    return;
  }

  if (!user.spreadsheet_id || !user.enc_refresh_token) {
    await tgSendMessage(
      chatId,
      '🔐 Сначала подключите ваш Google Диск (займёт 10 секунд):',
      config.botToken,
      connectDriveKeyboard(uid, config),
      fetchImpl
    );
    return;
  }

  const dashKb = { inline_keyboard: [[{ text: '📊 Открыть Дашборд', web_app: { url: config.appBaseUrl } }]] };

  if (cmd === '/dashboard') {
    await tgSendMessage(chatId, '📊 <b>Персональный дашборд:</b>', config.botToken, dashKb, fetchImpl);
    return;
  }

  if (cmd === '/balance') {
    await handleCallback({ id: 'cmd', from: { id: Number(uid) }, data: 'menu_balance', message: { chat: { id: chatId } } }, config, store, fetchImpl);
    return;
  }

  if (cmd === '/budget') {
    await handleCallback({ id: 'cmd', from: { id: Number(uid) }, data: 'menu_budget', message: { chat: { id: chatId } } }, config, store, fetchImpl);
    return;
  }

  if (cmd === '/goals') {
    await tgSendMessage(
      chatId,
      '🎯 <b>Финансовые цели и Копилка</b>\nОтправьте <code>Отложил 15000 драм на отпуск</code> или откройте Дашборд для управления целями.',
      config.botToken,
      dashKb,
      fetchImpl
    );
    return;
  }

  if (cmd === '/debts') {
    await tgSendMessage(
      chatId,
      '🤝 <b>Учет долгов и займов</b>\nПримеры:\n• <code>Занял Саше 50 евро</code>\n• <code>Вернул долг Питу 10к</code>',
      config.botToken,
      dashKb,
      fetchImpl
    );
    return;
  }

  if (cmd === '/undo') {
    try {
      const token = await getValidAccessToken(uid, store, config, fetchImpl);
      const res = await deleteTransactionById(token, user.spreadsheet_id, undefined, fetchImpl);
      if (res.success) {
        await tgSendMessage(
          chatId,
          `↩️ <b>Отменена последняя операция #${escHtml(res.deletedId)}</b>\n${res.type}: ${formatMoney(res.amount, res.currency)} (${escHtml(res.comment)})\n💼 Баланс ${res.currency}: <b>${formatMoney(res.balances[res.currency] || 0, res.currency)}</b>`,
          config.botToken,
          dashKb,
          fetchImpl
        );
      } else {
        await tgSendMessage(chatId, `ℹ️ ${escHtml(res.error)}`, config.botToken, dashKb, fetchImpl);
      }
    } catch (e) {
      if (e instanceof GoogleReauthRequiredError) {
        await tgSendMessage(chatId, `🔐 ${escHtml(e.message)}`, config.botToken, connectDriveKeyboard(uid, config), fetchImpl);
        return;
      }
      throw e;
    }
    return;
  }

  if (cmd === '/setbalance') {
    const arg = text.replace(/^\/\S+\s*/, '').trim();
    const q = tryQuickParse(`Текущий баланс ${arg}`, normalizeCurrencyCode(user.primary_currency, 'VND'));
    if (!q || q.type !== 'balance_set' || q.amount === undefined || q.amount < 0) {
      await tgSendMessage(chatId, '💼 Пример: <code>/setbalance 10000000 VND</code> или <code>/setbalance 500 EUR</code>', config.botToken, undefined, fetchImpl);
      return;
    }
    const token = await getValidAccessToken(uid, store, config, fetchImpl);
    const res = await appendTransaction(token, user.spreadsheet_id, {
      kind: 'balance_set',
      amount: q.amount,
      currency: q.currency || user.primary_currency,
      category: 'Установка баланса',
      comment: 'Установка баланса (/setbalance)',
      source: 'Telegram'
    }, fetchImpl);
    await tgSendMessage(chatId, `✅ Баланс ${res.currency} установлен: <b>${formatMoney(res.newBalance, res.currency)}</b>`, config.botToken, dashKb, fetchImpl);
    return;
  }

  // Parse text / voice / image
  const defCur = normalizeCurrencyCode(user.primary_currency, 'VND');
  let parsed: ParsedOperation | null = null;
  let transcript = '';

  try {
    if (isVoice) {
      const fObj = (msg.voice || msg.audio) as { file_id: string; mime_type?: string };
      const media = await downloadTgFileBase64(fObj.file_id, config.botToken, fObj.mime_type || 'audio/ogg', fetchImpl);
      const vRes = await parseVoiceWithCascade(media.base64, media.mimeType, config.geminiApiKey, defCur, fetchImpl);
      parsed = vRes.parsed;
      transcript = vRes.transcript;
    } else if ((photos && photos.length > 0) || isImageDoc) {
      const caption = String(msg.caption || '').trim();
      const capParsed = caption ? tryQuickParse(caption, defCur) : null;
      const fileId = photos?.length ? photos[photos.length - 1].file_id : String(doc?.file_id || '');
      const media = await downloadTgFileBase64(fileId, config.botToken, doc?.mime_type || 'image/jpeg', fetchImpl);
      try {
        parsed = await callGeminiJson(
          [
            { inlineData: { mimeType: media.mimeType, data: media.base64 } },
            { text: `Распознай чек или перевод${caption ? `. Подпись: ${caption}` : ''}` }
          ],
          config.geminiApiKey,
          defCur,
          fetchImpl
        );
      } catch (e) {
        if (capParsed) parsed = capParsed;
        else throw e;
      }
    } else if (text) {
      parsed = tryQuickParse(text, defCur);
      if (!parsed) {
        try {
          parsed = await callGeminiJson([{ text: `Сообщение пользователя:\n${text}` }], config.geminiApiKey, defCur, fetchImpl);
        } catch (e) {
          parsed = buildQuickExpenseFallback(text, defCur);
          if (!parsed) throw e;
        }
      }
    }
  } catch (e) {
    await tgSendMessage(chatId, `⚠️ <b>Не удалось распознать:</b> ${escHtml((e as Error).message)}`, config.botToken, undefined, fetchImpl);
    return;
  }

  if (!parsed || parsed.type === 'none' || (!parsed.amount && parsed.type !== 'balance_set' && parsed.type !== 'exchange')) {
    const msgTxt = isVoice
      ? `🎙 <b>Голосовое распознано, но операция не обнаружена.</b>${transcript ? `\n📝 <i>«${escHtml(transcript)}»</i>` : ''}`
      : '❓ Финансовая операция не распознана. Пример: <code>Кофе 2500 драм</code> или <code>Обед 18 евро</code>.';
    await tgSendMessage(chatId, msgTxt, config.botToken, undefined, fetchImpl);
    return;
  }

  // 60s anti-duplicate protection
  const amount = Math.abs(Number(parsed.amount || 0));
  const cur = normalizeCurrencyCode(parsed.currency, defCur);
  const sigKey = `tx:${crypto.createHash('sha256').update(`${uid}|${parsed.type}|${amount}|${cur}|${parsed.category || ''}|${parsed.comment || text}`).digest('hex').slice(0, 24)}`;
  const notDup = await store.claimDedupKey(sigKey, 60);
  if (!notDup) {
    await tgSendMessage(chatId, '🛡 <i>Дубль операции за последние 60 секунд пропущен.</i>', config.botToken, dashKb, fetchImpl);
    return;
  }

  try {
    const token = await getValidAccessToken(uid, store, config, fetchImpl);

    if (parsed.type === 'balance_set') {
      const res = await appendTransaction(token, user.spreadsheet_id, {
        kind: 'balance_set',
        amount,
        currency: cur,
        category: 'Установка баланса',
        comment: parsed.comment || 'Установка баланса',
        source: isVoice ? 'Telegram Voice' : 'Telegram'
      }, fetchImpl);
      let limitLine = '';
      try {
        const st = await loadDashboardState(token, user.spreadsheet_id, cur, fetchImpl);
        limitLine = `\n⏳ Лимит в день (${st.horizon.daysLeft} дн.): <b>${formatMoney(st.horizon.dailyLimit, st.primaryCurrency)}/день</b>`;
      } catch {
        // Optional horizon info
      }
      const voiceHdr = isVoice && transcript ? `🎙 <i>«${escHtml(transcript)}»</i>\n\n` : '';
      await tgSendMessage(
        chatId,
        `${voiceHdr}✅ <b>Баланс ${cur} установлен:</b> <b>${formatMoney(res.newBalance, cur)}</b>${limitLine}`,
        config.botToken,
        dashKb,
        fetchImpl
      );
      return;
    }

    if (parsed.type === 'income' || parsed.type === 'expense') {
      const kind = parsed.type;
      const cat = parsed.category || (kind === 'income' ? 'Доход' : 'Разное');
      const comment = parsed.comment || cat;
      const res = await appendTransaction(token, user.spreadsheet_id, {
        kind,
        amount,
        currency: cur,
        category: cat,
        comment,
        source: isVoice ? 'Telegram Voice' : 'Telegram'
      }, fetchImpl);
      const kb = {
        inline_keyboard: [
          [{ text: '🗑 Отменить запись', callback_data: `undo_tx:${res.txId}` }, { text: '📊 Дашборд', web_app: { url: config.appBaseUrl } }]
        ]
      };
      let st: Awaited<ReturnType<typeof loadDashboardState>> | null = null;
      try {
        st = await loadDashboardState(token, user.spreadsheet_id, cur, fetchImpl);
      } catch {
        // Fallback without horizon if dashboard load fails
      }
      const eqCur = st && st.primaryCurrency !== cur ? st.primaryCurrency : (cur === 'USD' ? 'RUB' : 'USD');
      const eqVal = st ? convertCurrency(amount, cur, eqCur, st.rates) : 0;
      const eqText = st && eqVal > 0 ? ` (~${formatMoney(eqVal, eqCur)})` : '';
      const limitLine = st
        ? `\n⏳ Лимит в день (${st.horizon.daysLeft} дн.): <b>${formatMoney(st.horizon.dailyLimit, st.primaryCurrency)}/день</b>`
        : '';
      const voiceHdr = isVoice && transcript ? `🎙 <i>«${escHtml(transcript)}»</i>\n\n` : '';

      if (kind === 'income') {
        const alloc = calculateIncomeAllocation(amount, cur, st?.budgetModel || '70/20/10');
        const allocLines = alloc.allocations.map((a) => `• ${a.icon} ${escHtml(a.category)}: <b>${a.formatted}</b> (${a.pct}%)`).join('\n');
        await tgSendMessage(
          chatId,
          `${voiceHdr}🟢 <b>Пополнение баланса записано</b> [запись #${escHtml(res.txId)}]\n` +
          `💰 Сумма: <b>+${formatMoney(amount, cur)}</b>${eqText}\n` +
          `📂 Категория: <b>${escHtml(cat)}</b>\n` +
          `📝 Описание: ${escHtml(comment)}\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `💵 Баланс (${cur}): <b>${formatMoney(res.newBalance, cur)}</b>${limitLine}\n` +
          `━━━━━━━━━━━━━━━━━━\n${allocLines}`,
          config.botToken,
          kb,
          fetchImpl
        );
      } else {
        await tgSendMessage(
          chatId,
          `${voiceHdr}✅ <b>Записано</b> [запись #${escHtml(res.txId)}]\n` +
          `📂 Категория: <b>${escHtml(cat)}</b>\n` +
          `💸 Сумма: <b>-${formatMoney(amount, cur)}</b>${eqText}\n` +
          `📝 Описание: ${escHtml(comment)}\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `💰 На руках (${cur}): <b>${formatMoney(res.newBalance, cur)}</b>${limitLine}`,
          config.botToken,
          kb,
          fetchImpl
        );
      }
      return;
    }

    if (parsed.type === 'exchange') {
      const voiceHdr = isVoice && transcript ? `🎙 <i>«${escHtml(transcript)}»</i>\n\n` : '';
      await tgSendMessage(
        chatId,
        `${voiceHdr}💱 Операция обмена распознана. Для точного учёта мультивалютных счетов используй дашборд или укажи расход/пополнение в нужной валюте.`,
        config.botToken,
        dashKb,
        fetchImpl
      );
      return;
    }

    if (parsed.type === 'debt_borrow' || parsed.type === 'debt_lend') {
      const dType = parsed.type === 'debt_borrow' ? 'borrow' : 'lend';
      const person = parsed.counterparty || (dType === 'borrow' ? 'Кредитор' : 'Заёмщик');
      const res = await addDebtRecord(token, user.spreadsheet_id, {
        debtType: dType,
        counterparty: person,
        amount,
        currency: cur,
        dueDate: parsed.due_date,
        note: parsed.due_condition
      }, fetchImpl);
      await tgSendMessage(
        chatId,
        `🤝 <b>${dType === 'borrow' ? 'Взят долг' : 'Выдан заём'}: ${escHtml(person)}</b>\n💰 ${formatMoney(amount, cur)}\n💼 Баланс ${cur}: <b>${formatMoney(res.balances[cur] || 0, cur)}</b>`,
        config.botToken,
        dashKb,
        fetchImpl
      );
      return;
    }

    if (parsed.type === 'debt_repay') {
      const person = parsed.counterparty || 'Контрагент';
      const dir = parsed.repay_direction || 'out';
      const res = await repayDebtRecord(token, user.spreadsheet_id, {
        counterparty: person,
        direction: dir,
        amount,
        currency: cur
      }, fetchImpl);
      await tgSendMessage(
        chatId,
        `✅ <b>${dir === 'out' ? 'Возврат долга' : 'Возврат займа'}: ${formatMoney(amount, cur)}</b>\n👤 ${escHtml(res.counterparty)} • Остаток: <b>${formatMoney(res.remaining, cur)}</b>\n💼 Баланс ${cur}: <b>${formatMoney(res.balances[cur] || 0, cur)}</b>`,
        config.botToken,
        dashKb,
        fetchImpl
      );
      return;
    }

    if (parsed.type === 'goal_deposit') {
      const gName = parsed.goal_name || parsed.comment || 'Копилка';
      const res = await depositGoalRecord(token, user.spreadsheet_id, { goalName: gName, amount, currency: cur }, fetchImpl);
      await tgSendMessage(
        chatId,
        `🎯 <b>Отложено на цель «${escHtml(gName)}»: ${formatMoney(amount, cur)}</b>\n💼 Баланс ${cur}: <b>${formatMoney(res.newBalance, cur)}</b>`,
        config.botToken,
        dashKb,
        fetchImpl
      );
    }
  } catch (e) {
    if (e instanceof GoogleReauthRequiredError) {
      await tgSendMessage(chatId, `🔐 ${escHtml(e.message)}`, config.botToken, connectDriveKeyboard(uid, config), fetchImpl);
      return;
    }
    throw e;
  }
}
