export interface AppConfig {
  port: number;
  appBaseUrl: string;
  botToken: string;
  webhookSecret: string;
  adminTelegramId: string;
  geminiApiKey: string;
  googleClientId: string;
  googleClientSecret: string;
  googleRedirectUri: string;
  tokenEncryptionKey: string;
  tursoDatabaseUrl: string;
  tursoAuthToken: string;
  timezone: string;
}

export function loadConfig(): AppConfig {
  const appBaseUrl = (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return {
    port: Number(process.env.PORT || 3000),
    appBaseUrl,
    botToken: process.env.BOT_TOKEN || '',
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
    adminTelegramId: String(process.env.ADMIN_TELEGRAM_ID || '289470090'),
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || `${appBaseUrl}/auth/google/callback`,
    tokenEncryptionKey:
      process.env.TOKEN_ENCRYPTION_KEY ||
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    tursoDatabaseUrl: process.env.TURSO_DATABASE_URL || 'file:./data/local.db',
    tursoAuthToken: process.env.TURSO_AUTH_TOKEN || '',
    timezone: process.env.TZ || 'Asia/Ho_Chi_Minh'
  };
}
