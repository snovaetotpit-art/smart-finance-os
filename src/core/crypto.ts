import crypto from 'node:crypto';

function getAesKey(keyHex: string): Buffer {
  const clean = (keyHex || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return Buffer.from(clean, 'hex');
  }
  return crypto.createHash('sha256').update(clean || 'dev-fallback-key').digest();
}

export function encryptToken(plaintext: string, keyHex: string): string {
  const key = getAesKey(keyHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptToken(payload: string, keyHex: string): string {
  const parts = String(payload || '').split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token format');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const key = getAesKey(keyHex);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

export function signHmacHex(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export interface TelegramInitUser {
  tg_id: string;
  username: string;
  first_name: string;
}

export interface InitDataValidationResult {
  valid: boolean;
  user?: TelegramInitUser;
  authDate?: number;
  error?: string;
}

/**
 * Validates Telegram Mini App initData per official HMAC-SHA256 spec (Bot API 8.0+ compatible).
 * Only `hash` is excluded from data_check_string (`signature` is included if present).
 */
export function validateTelegramInitData(
  initDataRaw: string,
  botToken: string,
  maxAgeSec = 86400
): InitDataValidationResult {
  if (!initDataRaw || !botToken) {
    return { valid: false, error: 'Missing initData or botToken' };
  }
  const params = new URLSearchParams(initDataRaw);
  const receivedHash = params.get('hash');
  if (!receivedHash || !/^[0-9a-fA-F]{64}$/.test(receivedHash)) {
    return { valid: false, error: 'Missing or invalid hash' };
  }

  const pairs: string[] = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (!constantTimeEqual(expectedHash.toLowerCase(), receivedHash.toLowerCase())) {
    return { valid: false, error: 'Invalid initData signature' };
  }

  const authDate = Number(params.get('auth_date') || '0');
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > maxAgeSec || authDate > nowSec + 300) {
    return { valid: false, error: 'Expired initData' };
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { valid: false, error: 'Missing user in initData' };
  }
  try {
    const parsedUser = JSON.parse(userRaw) as { id?: number | string; username?: string; first_name?: string };
    if (!parsedUser.id) {
      return { valid: false, error: 'Missing user.id in initData' };
    }
    return {
      valid: true,
      authDate,
      user: {
        tg_id: String(parsedUser.id),
        username: String(parsedUser.username || ''),
        first_name: String(parsedUser.first_name || 'Друг')
      }
    };
  } catch {
    return { valid: false, error: 'Malformed user JSON in initData' };
  }
}
