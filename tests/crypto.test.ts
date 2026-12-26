import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { decryptToken, encryptToken, validateTelegramInitData } from '../src/core/crypto.js';

function makeInitData(botToken: string, userObj: Record<string, unknown>, authDate: number, extra: Record<string, string> = {}) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify(userObj),
    ...extra
  });
  const pairs: string[] = [];
  for (const [k, v] of params.entries()) pairs.push(`${k}=${v}`);
  pairs.sort();
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(pairs.join('\n')).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('AES-256-GCM token encryption roundtrip & tamper detection', () => {
  const key = 'a'.repeat(64);
  const enc = encryptToken('1//refresh_secret_token', key);
  assert.notEqual(enc, '1//refresh_secret_token');
  assert.equal(decryptToken(enc, key), '1//refresh_secret_token');

  const tampered = enc.slice(0, -2) + (enc.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => decryptToken(tampered, key));
});

test('validateTelegramInitData validates standard and Bot API 8.0 signature payloads', () => {
  const botToken = '123456:TEST_TOKEN';
  const now = Math.floor(Date.now() / 1000);
  const raw = makeInitData(botToken, { id: 289470090, username: 'mrqrad', first_name: 'Andrew' }, now, {
    signature: 'bot-api-8-ed25519-sig'
  });

  const ok = validateTelegramInitData(raw, botToken);
  assert.equal(ok.valid, true);
  assert.equal(ok.user?.tg_id, '289470090');

  const badSig = raw.replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64));
  assert.equal(validateTelegramInitData(badSig, botToken).valid, false);

  const expired = makeInitData(botToken, { id: 1 }, now - 90000);
  assert.equal(validateTelegramInitData(expired, botToken, 86400).valid, false);
});
