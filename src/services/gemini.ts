import { normalizeCurrencyCode, SUPPORTED_CURRENCIES, type CurrencyCode } from '../core/currencies.js';
import { buildQuickExpenseFallback, tryQuickParse, type ParsedOperation } from '../core/parser.js';

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

const GEMINI_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];

const SYSTEM_PROMPT = `Ты персональный финансовый ассистент Smart Finance OS.
Распознай финансовую операцию из текста, транскрипта голосового сообщения или фото чека/банковского перевода.
Типы (type):
- "expense": расход (кофе, продукты, аренда, покупки, такси).
- "income": пополнение баланса, поступление денег, зарплата, аренда, перевод ("мне пришло 15 миллионов донгов", "500 евро пришло", "+50000").
- "balance_set": установка текущего остатка ("текущий баланс 10 миллионов донгов", "установи баланс 500 евро").
- "debt_borrow": пользователь ВЗЯЛ в долг у кого-то ("взял в долг у Пита 10к"). Укажи counterparty в именительном падеже.
- "debt_lend": пользователь ДАЛ в долг кому-то ("занял Диме 500к"). Укажи counterparty в именительном падеже.
- "debt_repay": ВОЗВРАТ долга! repay_direction="out" если пользователь сам вернул долг ("вернул долг Питу 10 000 донгов"); repay_direction="in" если долг вернули пользователю ("Пит вернул мне долг 10к"). НИКОГДА не путай с debt_borrow!
- "goal_deposit": отложил в копилку / на цель (укажи goal_name).
- "exchange": обмен валют (from_amount, from_currency, to_amount, to_currency).
- "none": если финансовой операции нет.
Правила для чеков и скриншотов (MB Bank, Vietcombank, Techcombank, Сбер, Т-Банк, армянские и европейские чеки):
- Извлекай ТОЛЬКО итоговую сумму оплаты/перевода ("Tổng cộng", "Thanh toán", "Итого", "Total", "Ընդամենը").
- ИГНОРИРУЙ НДС ("GTGT", "VAT"), сдачу ("Tiền thừa"), номер карты/счёта и остаток на счёте ("Số dư").
- Для вьетнамских чеков 65.000 или 1,250,000 означает целые VND (65000 и 1250000).
Валюты: строго один из ['VND', 'RUB', 'USD', 'USDT', 'EUR', 'AMD'] (донгов->VND, руб->RUB, $->USD, usdt->USDT, евро/€->EUR, драм/драмов/֏->AMD).
Верни строгий JSON.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    type: { type: 'STRING', enum: ['expense', 'income', 'balance_set', 'debt_borrow', 'debt_lend', 'debt_repay', 'goal_deposit', 'exchange', 'none'] },
    repay_direction: { type: 'STRING', enum: ['out', 'in'] },
    amount: { type: 'NUMBER' },
    currency: { type: 'STRING', enum: [...SUPPORTED_CURRENCIES] },
    category: { type: 'STRING' },
    comment: { type: 'STRING' },
    is_baseline: { type: 'BOOLEAN' },
    counterparty: { type: 'STRING' },
    due_date: { type: 'STRING' },
    due_condition: { type: 'STRING' },
    goal_name: { type: 'STRING' },
    from_amount: { type: 'NUMBER' },
    from_currency: { type: 'STRING', enum: [...SUPPORTED_CURRENCIES] },
    to_amount: { type: 'NUMBER' },
    to_currency: { type: 'STRING', enum: [...SUPPORTED_CURRENCIES] }
  },
  required: ['type']
};

export async function callGeminiJson(
  parts: Array<Record<string, unknown>>,
  apiKey: string,
  defaultCur: CurrencyCode = 'VND',
  fetchImpl: typeof fetch = fetch
): Promise<ParsedOperation> {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY не задан');
  }
  let lastErr = 'Gemini unavailable';
  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    const url = `${GEMINI_API_URL}/${model}:generateContent?key=${apiKey}`;
    const payload = {
      contents: [{ parts }],
      systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT}\nОсновная валюта пользователя по умолчанию: ${defaultCur}` }] },
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        maxOutputTokens: 1024
      }
    };
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const cand = json.candidates?.[0];
        if (!cand?.content) return { type: 'none' };
        const text = cand.content.parts?.[0]?.text;
        if (!text) return { type: 'none' };
        const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const parsed = JSON.parse(clean) as ParsedOperation;
        if (parsed.currency) {
          parsed.currency = normalizeCurrencyCode(parsed.currency, defaultCur);
        }
        return parsed;
      }
      lastErr = `${model} HTTP ${res.status}`;
      if (res.status === 400 || res.status === 404) continue;
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 400 + i * 200));
      }
    } catch (e) {
      lastErr = `${model}: ${(e as Error).message}`;
    }
  }
  throw new Error(lastErr);
}

export async function transcribeAudio(
  base64Audio: string,
  mimeType: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  if (!apiKey) return '';
  const url = `${GEMINI_API_URL}/gemini-3.5-transcribe:generateContent?key=${apiKey}`;
  const payload = {
    contents: [
      {
        parts: [
          { inlineData: { mimeType: mimeType || 'audio/ogg', data: base64Audio } },
          { text: 'Транскрибируй речь дословно на языке оригинала (русский, вьетнамский, армянский или английский). Если речи нет или только тишина, верни ровно EMPTY.' }
        ]
      }
    ],
    generationConfig: { temperature: 0.0, maxOutputTokens: 256 }
  };
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`transcribe HTTP ${res.status}`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const out = String(json.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  if (!out || /^EMPTY$/i.test(out)) return '';
  return out;
}

export async function parseVoiceWithCascade(
  base64Audio: string,
  mimeType: string,
  apiKey: string,
  defaultCur: CurrencyCode,
  fetchImpl: typeof fetch = fetch
): Promise<{ parsed: ParsedOperation; transcript: string }> {
  let transcript = '';
  try {
    transcript = await transcribeAudio(base64Audio, mimeType, apiKey, fetchImpl);
  } catch {
    // Fallback to multimodal
  }

  if (transcript) {
    const quick = tryQuickParse(transcript, defaultCur);
    if (quick) return { parsed: quick, transcript };
    try {
      const parsed = await callGeminiJson(
        [{ text: `Транскрипт голосового сообщения пользователя:\n${transcript}` }],
        apiKey,
        defaultCur,
        fetchImpl
      );
      return { parsed, transcript };
    } catch (e) {
      const fb = buildQuickExpenseFallback(transcript, defaultCur);
      if (fb) return { parsed: fb, transcript };
      throw e;
    }
  }

  const parsed = await callGeminiJson(
    [
      { inlineData: { mimeType: mimeType || 'audio/ogg', data: base64Audio } },
      { text: 'Распознай голосовую финансовую команду пользователя:' }
    ],
    apiKey,
    defaultCur,
    fetchImpl
  );
  return { parsed, transcript: '' };
}
