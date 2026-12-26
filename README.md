# Smart Finance OS

Zero-Financial-Data Telegram Finance Bot & Mini App built with TypeScript, Hono, Turso/libSQL, Google OAuth (`drive.file`), Google Sheets API v4, and Gemini AI.

## Key Properties
- **Zero-Financial-Data DB:** Server database stores ONLY `tg_id`, `spreadsheet_id`, AES-256-GCM encrypted Google OAuth tokens, `primary_currency`, `tariff`, `oauth_states`, and `dedup_keys`. No transactions, balances, debts, or goals are stored on the server.
- **2-Click Google Drive Onboarding:** `🔐 Подключить Google Диск` (`https://www.googleapis.com/auth/drive.file`) creates a private 4-sheet spreadsheet directly in the user's Google Drive.
- **6 Currencies:** `VND (₫)`, `RUB (₽)`, `USD ($)`, `USDT`, `EUR (€)`, `AMD (֏)` with live rates (`open.er-api.com`) and manual overrides.
- **Voice & Receipts:** Stage-1 `gemini-3.5-transcribe` + Gemini Flash cascade + 0ms parser + 60s anti-duplicate guard + `/undo`.

## Local Setup & Tests
```bash
npm install
cp .env.example .env
npm run typecheck
npm test
npm run dev
```

## Google Cloud Console OAuth Setup
1. Enable **Google Sheets API** in your Google Cloud project.
2. Configure **OAuth Consent Screen** (External; add test users while in Testing). Add scope `https://www.googleapis.com/auth/drive.file`.
3. Create **OAuth Client ID** (Web application) with Authorized redirect URI:
   `https://<your-domain>/auth/google/callback`

## Deploy (GitHub → Vercel / Railway)
1. Push repository to GitHub and import into Vercel (or Railway).
2. Set all environment variables from `.env.example` (`TOKEN_ENCRYPTION_KEY` = 64 hex chars).
3. Register Telegram Webhook with secret token:
   ```bash
   curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{"url":"https://<your-domain>/api/telegram/webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message","callback_query"]}'
   ```
4. Set Mini App Menu Button:
   ```bash
   curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setChatMenuButton" \
     -H "Content-Type: application/json" \
     -d '{"menu_button":{"type":"web_app","text":"📊 Дашборд","web_app":{"url":"https://<your-domain>"}}}'
   ```
