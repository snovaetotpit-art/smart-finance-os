import type { AppConfig } from '../config.js';
import { decryptToken, encryptToken } from '../core/crypto.js';
import type { UserStore } from './store.js';

export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export class GoogleReauthRequiredError extends Error {
  constructor(message = 'Требуется повторное подключение Google Диска') {
    super(message);
    this.name = 'GoogleReauthRequiredError';
  }
}

export function buildGoogleAuthUrl(state: string, config: AppConfig): string {
  const params = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: config.googleRedirectUri,
    response_type: 'code',
    scope: GOOGLE_DRIVE_FILE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

export async function exchangeCodeForTokens(
  code: string,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch
): Promise<GoogleTokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: config.googleClientId,
    client_secret: config.googleClientSecret,
    redirect_uri: config.googleRedirectUri,
    grant_type: 'authorization_code'
  });
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  const json = (await res.json()) as GoogleTokenResponse;
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `Google OAuth HTTP ${res.status}`);
  }
  return json;
}

export async function getValidAccessToken(
  tgId: string,
  store: UserStore,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const user = await store.getUser(tgId);
  if (!user) throw new GoogleReauthRequiredError('Пользователь не найден');

  const now = Math.floor(Date.now() / 1000);
  if (user.enc_access_token && user.token_expires_at > now + 60) {
    try {
      return decryptToken(user.enc_access_token, config.tokenEncryptionKey);
    } catch {
      // Fall through to refresh
    }
  }

  if (!user.enc_refresh_token) {
    throw new GoogleReauthRequiredError('Google Диск не подключён. Нажмите «Подключить Google Диск».');
  }

  const refreshToken = decryptToken(user.enc_refresh_token, config.tokenEncryptionKey);
  const body = new URLSearchParams({
    client_id: config.googleClientId,
    client_secret: config.googleClientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  const json = (await res.json()) as GoogleTokenResponse;
  if (!res.ok || !json.access_token) {
    if (json.error === 'invalid_grant') {
      await store.clearUserTokens(tgId);
      throw new GoogleReauthRequiredError('Доступ к Google Диску отозван или истёк. Переподключите его.');
    }
    throw new Error(json.error_description || json.error || `Token refresh HTTP ${res.status}`);
  }

  const expiresAt = now + Number(json.expires_in || 3600);
  const encAccess = encryptToken(json.access_token, config.tokenEncryptionKey);
  const encRefresh = json.refresh_token
    ? encryptToken(json.refresh_token, config.tokenEncryptionKey)
    : null;
  await store.setUserTokens(tgId, encRefresh, encAccess, expiresAt);
  return json.access_token;
}
