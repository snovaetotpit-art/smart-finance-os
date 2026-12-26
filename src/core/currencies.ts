export const SUPPORTED_CURRENCIES = ['VND', 'RUB', 'USD', 'USDT', 'EUR', 'AMD'] as const;
export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number];

/**
 * Rates are expressed as "units of currency per 1 USD".
 */
export interface CurrencyRates {
  USD: number;
  USDT: number;
  RUB: number;
  VND: number;
  EUR: number;
  AMD: number;
  updatedAt?: string;
}

export const DEFAULT_RATES: CurrencyRates = {
  USD: 1,
  USDT: 1,
  RUB: 82.62,
  VND: 25711,
  EUR: 0.92,
  AMD: 390.0
};

const CURRENCY_META: Record<CurrencyCode, { symbol: string; label: string; decimals: number }> = {
  RUB: { symbol: '₽', label: 'Российский рубль', decimals: 0 },
  VND: { symbol: '₫', label: 'Вьетнамский донг', decimals: 0 },
  USD: { symbol: '$', label: 'Доллар США', decimals: 2 },
  USDT: { symbol: 'USDT', label: 'Tether USDT', decimals: 2 },
  EUR: { symbol: '€', label: 'Евро', decimals: 2 },
  AMD: { symbol: '֏', label: 'Армянский драм', decimals: 0 }
};

let liveRatesCache: { rates: CurrencyRates; fetchedAt: number } | null = null;

export function normalizeCurrencyCode(raw: string | undefined | null, fallback: CurrencyCode = 'VND'): CurrencyCode {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === '₫' || s === 'vnd' || s.startsWith('донг')) return 'VND';
  if (s === '₽' || s === 'rub' || s.startsWith('руб')) return 'RUB';
  if (s === 'usdt') return 'USDT';
  if (s === '$' || s === 'usd' || s.startsWith('доллар') || s.startsWith('бакс')) return 'USD';
  if (s === '€' || s === 'eur' || s.startsWith('евро')) return 'EUR';
  if (s === '֏' || s === 'amd' || s.startsWith('драм')) return 'AMD';
  const up = s.toUpperCase();
  if ((SUPPORTED_CURRENCIES as readonly string[]).includes(up)) {
    return up as CurrencyCode;
  }
  return fallback;
}

export function mergeRates(overrides?: Partial<Record<string, number>> | null): CurrencyRates {
  const base = liveRatesCache ? { ...liveRatesCache.rates } : { ...DEFAULT_RATES };
  if (!overrides) return base;
  for (const cur of SUPPORTED_CURRENCIES) {
    const val = Number(overrides[cur]);
    if (Number.isFinite(val) && val > 0) {
      base[cur] = val;
    }
  }
  return base;
}

export async function fetchLiveRates(
  overrides?: Partial<Record<string, number>> | null,
  forceRefresh = false
): Promise<CurrencyRates> {
  const now = Date.now();
  if (!forceRefresh && liveRatesCache && now - liveRatesCache.fetchedAt < 3600_000) {
    return mergeRates(overrides);
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const json = (await res.json()) as { result?: string; rates?: Record<string, number> };
      if (json.result === 'success' && json.rates) {
        const next: CurrencyRates = {
          USD: 1,
          USDT: 1,
          RUB: Number(json.rates.RUB) || DEFAULT_RATES.RUB,
          VND: Number(json.rates.VND) || DEFAULT_RATES.VND,
          EUR: Number(json.rates.EUR) || DEFAULT_RATES.EUR,
          AMD: Number(json.rates.AMD) || DEFAULT_RATES.AMD,
          updatedAt: new Date().toISOString()
        };
        liveRatesCache = { rates: next, fetchedAt: now };
      }
    }
  } catch {
    // Fallback silently to cached or DEFAULT_RATES
  }
  return mergeRates(overrides);
}

export function convertCurrency(
  amount: number,
  from: string,
  to: string,
  rates: CurrencyRates = DEFAULT_RATES
): number {
  const fromCur = normalizeCurrencyCode(from, 'USD');
  const toCur = normalizeCurrencyCode(to, 'USD');
  if (fromCur === toCur) return amount;
  const fromRate = rates[fromCur] || DEFAULT_RATES[fromCur] || 1;
  const toRate = rates[toCur] || DEFAULT_RATES[toCur] || 1;
  const usd = amount / fromRate;
  return usd * toRate;
}

export function formatMoney(amount: number, currency: string = 'VND'): string {
  const cur = normalizeCurrencyCode(currency, 'VND');
  const meta = CURRENCY_META[cur];
  const rounded = meta.decimals === 0 ? Math.round(amount) : Number(amount.toFixed(2));
  const absStr = Math.abs(rounded).toLocaleString('ru-RU', {
    minimumFractionDigits: 0,
    maximumFractionDigits: meta.decimals
  });
  const sign = rounded < 0 ? '-' : '';
  if (cur === 'USD') return `${sign}$${absStr}`;
  if (cur === 'USDT') return `${sign}${absStr} USDT`;
  return `${sign}${absStr} ${meta.symbol}`;
}

export function getCurrencyMeta(currency: string) {
  return CURRENCY_META[normalizeCurrencyCode(currency, 'VND')];
}
