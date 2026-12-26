import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { UserStore } from '../src/services/store.js';

function makeInitData(botToken: string, userObj: Record<string, unknown>) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(userObj)
  });
  const pairs: string[] = [];
  for (const [k, v] of params.entries()) pairs.push(`${k}=${v}`);
  pairs.sort();
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(pairs.join('\n')).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('E2E webhook + OAuth drive.file + voice STT + 60s dedup + /undo + RPC initData guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfo-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new UserStore(`file:${dbPath}`);
  const botToken = '999999:BOT_TEST';
  const config: AppConfig = {
    port: 0,
    appBaseUrl: 'https://sfo.example.com',
    botToken,
    webhookSecret: 'sec-123',
    adminTelegramId: '289470090',
    geminiApiKey: 'gem-key',
    googleClientId: 'cid',
    googleClientSecret: 'csec',
    googleRedirectUri: 'https://sfo.example.com/auth/google/callback',
    tokenEncryptionKey: 'b'.repeat(64),
    tursoDatabaseUrl: `file:${dbPath}`,
    tursoAuthToken: '',
    timezone: 'Asia/Ho_Chi_Minh'
  };

  const sentTgMessages: Array<{ method: string; body: Record<string, unknown> }> = [];
  const sheets: Record<string, unknown[][]> = {
    Transactions: [],
    Settings: [],
    Goals: [],
    Debts_Loans: []
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const rawBody = init?.body ? String(init.body) : '';

    if (url.startsWith('https://api.telegram.org/bot')) {
      const m = url.split('/').pop() || '';
      if (m === 'getFile') {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'voice/test.oga', file_size: 1200 } }), { status: 200 });
      }
      sentTgMessages.push({ method: m, body: rawBody ? JSON.parse(rawBody) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (url.startsWith('https://api.telegram.org/file/bot')) {
      return new Response(Buffer.from('OggS-fake-audio'), { status: 200 });
    }
    if (url.includes('gemini-3.5-transcribe')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Кофе 2500 драм' }] } }] }), { status: 200 });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.acc', refresh_token: '1//ref', expires_in: 3600 }), { status: 200 });
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
      return new Response(JSON.stringify({ spreadsheetId: 'ss-e2e-1' }), { status: 200 });
    }
    if (url.includes('/values:batchUpdate')) {
      const data = JSON.parse(rawBody).data as Array<{ range: string; values: unknown[][] }>;
      for (const item of data) sheets[item.range.split('!')[0]] = item.values;
      return new Response(JSON.stringify({ totalUpdatedRows: 1 }), { status: 200 });
    }
    if (url.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [{ values: sheets.Transactions }, { values: sheets.Settings }, { values: sheets.Goals }, { values: sheets.Debts_Loans }]
        }),
        { status: 200 }
      );
    }
    if (url.includes('/values/Settings!A1:C100') && method === 'GET') {
      return new Response(JSON.stringify({ values: sheets.Settings }), { status: 200 });
    }
    if (url.includes('/values/Settings!B') && method === 'PUT') {
      const rowNum = Number(url.match(/Settings!B(\d+)/)?.[1] || '1');
      sheets.Settings[rowNum - 1][1] = JSON.parse(rawBody).values[0][0];
      return new Response(JSON.stringify({ updatedCells: 1 }), { status: 200 });
    }
    if (url.includes(':append')) {
      const sheetName = url.match(/\/values\/([^!]+)!/)?.[1] || 'Transactions';
      sheets[sheetName].push(...JSON.parse(rawBody).values);
      return new Response(JSON.stringify({ updates: { updatedRows: 1 } }), { status: 200 });
    }
    if (url.includes('/values/Transactions!L') && method === 'PUT') {
      const rowNum = Number(url.match(/Transactions!L(\d+)/)?.[1] || '2');
      sheets.Transactions[rowNum - 1][11] = 'deleted';
      return new Response(JSON.stringify({ updatedCells: 1 }), { status: 200 });
    }
    if (url.includes('open.er-api.com')) {
      return new Response(JSON.stringify({ result: 'error' }), { status: 503 });
    }
    return new Response('{}', { status: 404 });
  };

  const { app } = createApp({ config, store, fetchImpl: mockFetch });

  // 1. Health & Webhook secret guard
  const hRes = await app.request('/api/health');
  assert.equal(hRes.status, 200);
  const hJson = (await hRes.json()) as { dbOk: boolean; dbMode: string; googleOAuthConfigured: boolean };
  assert.equal(hJson.dbOk, true);
  assert.equal(hJson.dbMode, 'sqlite');
  assert.equal(hJson.googleOAuthConfigured, true);
  const badWh = await app.request('/api/telegram/webhook', { method: 'POST', body: '{}' });
  assert.equal(badWh.status, 401);

  // 2. /start sends Google Drive OAuth button
  const startRes = await app.request('/api/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec-123' },
    body: JSON.stringify({
      update_id: 1,
      message: { message_id: 1, from: { id: 555, first_name: 'Арам' }, chat: { id: 555 }, text: '/start' }
    })
  });
  assert.equal(startRes.status, 200);
  const authBtnMsg = sentTgMessages.find((m) => m.method === 'sendMessage' && JSON.stringify(m.body).includes('/auth/google/start'));
  assert.ok(authBtnMsg);

  // 3. OAuth start -> callback creates private spreadsheet
  const kb = (authBtnMsg!.body.reply_markup as { inline_keyboard: Array<Array<{ url?: string }>> }).inline_keyboard;
  const startUrl = new URL(kb[0][0].url!);
  const authStartRes = await app.request(startUrl.pathname + startUrl.search);
  assert.equal(authStartRes.status, 302);
  const loc = new URL(authStartRes.headers.get('location')!);
  const stateParam = loc.searchParams.get('state')!;
  const cbRes = await app.request(`/auth/google/callback?code=auth-code&state=${stateParam}`);
  assert.equal(cbRes.status, 200);

  // 4. Voice message ("Кофе 2500 драм") -> Stage-1 STT -> записано
  await app.request('/api/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec-123' },
    body: JSON.stringify({
      update_id: 2,
      message: { message_id: 2, from: { id: 555 }, chat: { id: 555 }, voice: { file_id: 'f1', mime_type: 'audio/ogg' } }
    })
  });
  assert.equal(sheets.Transactions.length, 2); // header + 1 tx
  assert.equal(sheets.Transactions[1][5], 2500);
  assert.equal(sheets.Transactions[1][6], 'AMD');

  // 5. 60s anti-dup blocks identical voice/text within 60s
  await app.request('/api/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec-123' },
    body: JSON.stringify({
      update_id: 3,
      message: { message_id: 3, from: { id: 555 }, chat: { id: 555 }, text: 'Кофе 2500 драм' }
    })
  });
  assert.equal(sheets.Transactions.length, 2);

  // 6. RPC 401 without valid initData & 200 with valid initData
  const badRpc = await app.request('/api/rpc', { method: 'POST', body: JSON.stringify({ action: 'get_dashboard' }) });
  assert.equal(badRpc.status, 401);

  const initData = makeInitData(botToken, { id: 555, first_name: 'Арам' });
  const okRpc = await app.request('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-init-data': initData },
    body: JSON.stringify({ action: 'get_dashboard' })
  });
  assert.equal(okRpc.status, 200);
  const rpcJson = (await okRpc.json()) as { success: boolean; data: { balances: Record<string, number> } };
  assert.equal(rpcJson.data.balances.AMD, -2500);

  // 7. /undo rolls back the transaction
  await app.request('/api/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec-123' },
    body: JSON.stringify({
      update_id: 4,
      message: { message_id: 4, from: { id: 555 }, chat: { id: 555 }, text: '/undo' }
    })
  });
  assert.equal(sheets.Transactions[1][11], 'deleted');

  // 8. DB error in upsertUser returns JSON 500 (not raw Internal Server Error)
  const origUpsert = store.upsertUser.bind(store);
  store.upsertUser = async () => {
    throw new Error('EROFS simulated');
  };
  const errRpc = await app.request('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-init-data': initData },
    body: JSON.stringify({ action: 'get_dashboard' })
  });
  assert.equal(errRpc.status, 500);
  const errJson = (await errRpc.json()) as { success: boolean; error: string };
  assert.equal(errJson.success, false);
  assert.match(errJson.error, /EROFS simulated/);
  store.upsertUser = origUpsert;

  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
