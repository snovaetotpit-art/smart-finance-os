import { normalizeCurrencyCode, type CurrencyCode } from './currencies.js';

export type ParsedOpType =
  | 'expense'
  | 'income'
  | 'balance_set'
  | 'debt_borrow'
  | 'debt_lend'
  | 'debt_repay'
  | 'goal_deposit'
  | 'exchange'
  | 'none';

export interface ParsedOperation {
  type: ParsedOpType;
  amount?: number;
  currency?: CurrencyCode;
  category?: string;
  comment?: string;
  is_baseline?: boolean;
  repay_direction?: 'out' | 'in';
  counterparty?: string;
  due_date?: string;
  due_condition?: string;
  goal_name?: string;
  from_amount?: number;
  from_currency?: CurrencyCode;
  to_amount?: number;
  to_currency?: CurrencyCode;
}

const CURRENCY_TOKEN_RE =
  '(?:донг[а-яё]*|vnd|₫|руб[а-яё]*|rub|₽|доллар[а-яё]*|бакс[а-яё]*|usd|usdt|\\$|евро|eur|€|драм[а-яё]*|amd|֏)';

export function replaceRuWords(str: string): string {
  if (!str) return '';
  let s = String(str)
    .replace(/(^|[^А-Яа-яЁё])полмиллиона(?=$|[^А-Яа-яЁё])/gi, '$1500000')
    .replace(/(^|[^А-Яа-яЁё])полтысячи(?=$|[^А-Яа-яЁё])/gi, '$1500')
    .replace(/(^|[^А-Яа-яЁё])полтор[аы]\s+(?:миллион[а-яё]*|млн|лям[а-яё]*)(?=$|[^А-Яа-яЁё])/gi, '$11500000')
    .replace(/(^|[^А-Яа-яЁё])полтор[аы]\s+(?:тысяч[а-яё]*|тыс)(?=$|[^А-Яа-яЁё])/gi, '$11500');

  const hundreds: Record<string, number> = {
    сто: 100, двести: 200, триста: 300, четыреста: 400, пятьсот: 500,
    шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900
  };
  const tens: Record<string, number> = {
    двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
    шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90
  };
  const teens: Record<string, number> = {
    десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14,
    пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19
  };
  const units: Record<string, number> = {
    один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5,
    шесть: 6, семь: 7, восемь: 8, девять: 9
  };
  const mults: Record<string, number> = {
    тысяча: 1000, тысячи: 1000, тысяч: 1000, тыс: 1000,
    миллион: 1000000, миллиона: 1000000, миллионов: 1000000, млн: 1000000, лям: 1000000, ляма: 1000000, лямов: 1000000
  };

  const tokens = s.split(/(\s+)/);
  const out: string[] = [];
  let acc = 0;
  let total = 0;
  let hasNum = false;

  const flush = () => {
    if (hasNum) {
      out.push(String(total + acc));
      acc = 0;
      total = 0;
      hasNum = false;
    }
  };

  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) {
      if (!hasNum) out.push(tok);
      continue;
    }
    const clean = tok.toLowerCase().replace(/[.,!?;:()«»"']/g, '').replace(/ё/g, 'е');
    if (hundreds[clean] !== undefined) { acc += hundreds[clean]; hasNum = true; }
    else if (tens[clean] !== undefined) { acc += tens[clean]; hasNum = true; }
    else if (teens[clean] !== undefined) { acc += teens[clean]; hasNum = true; }
    else if (units[clean] !== undefined) { acc += units[clean]; hasNum = true; }
    else if (mults[clean] !== undefined) {
      const m = mults[clean];
      total += (acc === 0 ? 1 : acc) * m;
      acc = 0;
      hasNum = true;
    } else {
      if (hasNum) {
        flush();
        out.push(' ');
      }
      out.push(tok);
    }
  }
  flush();
  return out.join('');
}

export function extractMoney(normText: string, defaultCur: CurrencyCode = 'VND') {
  const re = new RegExp(
    `(?:^|[^A-Za-zА-Яа-яЁё0-9])(\\d+(?:[ \\u00a0.,]\\d{3})*(?:[.,]\\d+)?)\\s*(кк|kk|млн|миллион[а-яё]*|лям[а-яё]*|m|к|k|тыс[а-яё.]*)?\\s*(${CURRENCY_TOKEN_RE})?(?=$|[^A-Za-zА-Яа-яЁё0-9])`,
    'gi'
  );
  let best: { amount: number; curRaw: string; score: number; spanStart: number; spanEnd: number } | null = null;
  let m: RegExpExecArray | null;

  while ((m = re.exec(normText)) !== null) {
    const rawStr = m[1].replace(/[\s\u00a0]/g, '');
    let numVal: number;
    if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(rawStr)) numVal = parseFloat(rawStr.replace(/\./g, ''));
    else if (/^[1-9]\d{0,2}(?:,\d{3})+$/.test(rawStr)) numVal = parseFloat(rawStr.replace(/,/g, ''));
    else numVal = parseFloat(rawStr.replace(',', '.'));
    if (Number.isNaN(numVal) || numVal < 0) continue;

    const multRaw = (m[2] || '').toLowerCase();
    let mult = 1;
    if (/^(кк|kk|млн|m)$/.test(multRaw) || multRaw.startsWith('миллион') || multRaw.startsWith('лям')) mult = 1_000_000;
    else if (/^(к|k)$/.test(multRaw) || multRaw.startsWith('тыс')) mult = 1_000;

    const curRaw = (m[3] || '').toLowerCase();
    const score = (curRaw ? 2 : 0) + (mult > 1 ? 1 : 0);
    const leadingNonDigit = m[0].length - m[0].replace(/^[^0-9]+/, '').length;
    const spanStart = m.index + leadingNonDigit;
    const spanEnd = m.index + m[0].length;
    const cand = { amount: numVal * mult, curRaw, score, spanStart, spanEnd };
    if (!best || cand.score > best.score || (cand.score === best.score && cand.amount > best.amount)) {
      best = cand;
    }
  }

  if (!best) return null;
  const fallbackMatch = normText.match(new RegExp(`(${CURRENCY_TOKEN_RE})`, 'i'));
  const cur = normalizeCurrencyCode(best.curRaw || (fallbackMatch ? fallbackMatch[1] : ''), defaultCur);
  const amount = Math.abs(best.amount - Math.round(best.amount)) > 0.005 ? Number(best.amount.toFixed(2)) : Math.round(best.amount);
  return { amount, currency: cur, spanStart: best.spanStart, spanEnd: best.spanEnd };
}

function normPersonNom(rawName: string, isDative: boolean): string {
  let s = String(rawName || '').replace(/^[\s"'«».,!?:;()\-]+|[\s"'«».,!?:;()\-]+$/g, '');
  s = s.replace(/^(перед|у|от|к|для)\s+/i, '').trim();
  if (!s) return '';
  const map: Record<string, string> = {
    ване: 'Ваня', коле: 'Коля', пете: 'Петя', васе: 'Вася', жене: 'Женя',
    косте: 'Костя', илье: 'Илья', кате: 'Катя', оле: 'Оля', юле: 'Юля',
    ане: 'Аня', насте: 'Настя', тане: 'Таня', соне: 'Соня'
  };
  const low = s.toLowerCase().replace(/ё/g, 'е');
  if (map[low]) return map[low];
  if (!isDative) return s.charAt(0).toUpperCase() + s.slice(1);
  if (low.length >= 4 && low.endsWith('ею')) s = s.slice(0, -2) + 'ей';
  else if (low.length >= 4 && low.endsWith('ию')) s = s.slice(0, -2) + 'ий';
  else if (low.length >= 4 && low.endsWith('ом')) s = s.slice(0, -2);
  else if (low.length >= 4 && low.endsWith('ой')) s = s.slice(0, -2) + 'а';
  else if (low.length >= 3 && low.endsWith('у') && 'бвгджзклмнпрстфхцчшщ'.includes(low.charAt(low.length - 2))) s = s.slice(0, -1);
  else if (low.length >= 3 && low.endsWith('е') && 'бвгджзклмнпрстфхцчшщ'.includes(low.charAt(low.length - 2))) s = s.slice(0, -1) + 'а';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function tryQuickParse(text: string, defaultCur: CurrencyCode = 'VND'): ParsedOperation | null {
  const orig = String(text || '').trim();
  if (!orig || orig.startsWith('/')) return null;
  const norm = replaceRuWords(orig);
  const B_L = '(?:^|[^A-Za-zА-Яа-яЁё0-9])';
  const B_R = '(?=$|[^A-Za-zА-Яа-яЁё0-9])';

  // 1. Установка баланса
  if (
    new RegExp(
      `${B_L}(?:(?:текущий|актуальный|мой|стартовый|начальный)\\s+баланс|баланс\\s+(?:сейчас|на\\s+руках|равен)|(?:установи(?:ть)?|задай|задать|поставь|скорректируй|обнови(?:ть)?)\\s+(?:текущий\\s+|мой\\s+)?баланс)${B_R}|^\\s*баланс\\s*[:=\\-—]?\\s*\\d`,
      'i'
    ).test(norm)
  ) {
    const m = extractMoney(norm, defaultCur);
    if (m) {
      return { type: 'balance_set', amount: m.amount, currency: m.currency, category: 'Установка баланса', comment: 'Установка текущего баланса' };
    }
  }

  // 2. Возврат долга
  const repVerb = norm.match(new RegExp(`${B_L}(вернул[аи]?|отдал[аи]?|погасил[аи]?|закрыл[аи]?)${B_R}`, 'i'));
  if (repVerb && new RegExp(`${B_L}(долг[а-яё]*|займ[а-яё]*|заем[а-яё]*|заём[а-яё]*)${B_R}`, 'i').test(norm)) {
    const m = extractMoney(norm, defaultCur);
    if (m && m.amount > 0) {
      const hasMne = new RegExp(`${B_L}мне${B_R}`, 'i').test(norm);
      const beforeWords = (norm.slice(0, repVerb.index || 0).match(/[A-Za-zА-Яа-яЁё]+/g) || []).filter(
        (w) => !['я', 'сегодня', 'вчера', 'сейчас', 'уже'].includes(w.toLowerCase())
      );
      const dir: 'in' | 'out' = hasMne || beforeWords.length > 0 ? 'in' : 'out';
      const withoutAmt = `${norm.slice(0, m.spanStart)} ${norm.slice(m.spanEnd)}`;
      const stop = new Set([
        'вернул', 'вернула', 'вернули', 'отдал', 'отдала', 'погасил', 'закрыл',
        'долг', 'долги', 'долга', 'займ', 'заем', 'я', 'мне', 'свой', 'весь',
        'перед', 'у', 'от', 'к', 'сегодня', 'вчера',
        'донг', 'донга', 'донгов', 'руб', 'рубль', 'рубля', 'рублей', 'евро', 'драм', 'драма', 'драмов', 'доллар', 'долларов'
      ]);
      const candWords = (withoutAmt.match(/[A-Za-zА-Яа-яЁё\-]{2,}/g) || []).filter(
        (w) => !stop.has(w.toLowerCase().replace(/ё/g, 'е'))
      );
      if (candWords.length >= 1 && candWords.length <= 2) {
        return {
          type: 'debt_repay',
          repay_direction: dir,
          counterparty: normPersonNom(candWords[0], dir === 'out'),
          amount: m.amount,
          currency: m.currency,
          category: dir === 'out' ? 'Возврат долга' : 'Возврат займа',
          comment: orig
        };
      }
    }
  }

  // Сложные долги / цели / обмен -> на Gemini
  if (new RegExp(`${B_L}(долг[а-яё]*|занял[а-яё]*|одолжил[а-яё]*|займ[а-яё]*|заем[а-яё]*|цель|копилк[а-яё]*|отложил[а-яё]*|обменял[а-яё]*|поменял[а-яё]*)${B_R}`, 'i').test(norm)) {
    return null;
  }

  // 3. Доход / Пополнение
  const startsPlus = /^\+\s*\d/.test(norm);
  const hasIncomeVerb = new RegExp(
    `${B_L}(пришл[аио]|поступил[аио]?|получил[аи]?|зачислил[иа]?|перевел[иа]?|скинул[иа]?|капнул[аои]?|пополнил[а-яё]*|пополнение|приход|доход[а-яё]*|зарплат[а-яё]*|зп|аванс[а-яё]*|гонорар[а-яё]*)${B_R}`,
    'i'
  ).test(norm);
  if (startsPlus || hasIncomeVerb) {
    if (!new RegExp(`${B_L}(купил[а-яё]*|потратил[а-яё]*|оплатил[а-яё]*|заплатил[а-яё]*)${B_R}`, 'i').test(norm)) {
      const m = extractMoney(norm, defaultCur);
      if (m && m.amount > 0) {
        let cat = 'Доход';
        if (/зарплат|зп|аванс/i.test(norm)) cat = 'Зарплата';
        else if (/аренд/i.test(norm)) cat = 'Аренда';
        else if (/гонорар|фриланс|проект/i.test(norm)) cat = 'Фриланс / Гонорар';
        else if (/пополн/i.test(norm)) cat = 'Пополнение баланса';

        let desc = `${norm.slice(0, m.spanStart)} ${norm.slice(m.spanEnd)}`
          .replace(/^\s*\+\s*/, '')
          .replace(/^\s*(?:мне\s+)?(?:пришл[аио]|поступил[аио]?|пополнил[а-яё]*(?:\s+баланс[а-яё]*)?(?:\s+на)?|пополнение(?:\s+баланса)?(?:\s+на)?)(?=$|\s|[.,!?:;—\-])/i, '')
          .replace(/^[\s—\-–:=.,!]+|[\s—\-–:=.,!]+$/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        desc = desc ? desc.charAt(0).toUpperCase() + desc.slice(1) : cat;
        return { type: 'income', amount: m.amount, currency: m.currency, category: cat, comment: desc };
      }
    }
  }

  // 4. Быстрые категории расходов
  const kwMap: Array<[string, string, boolean]> = [
    ['напитк[а-яё]*|вод[аыу]|чай|сок|смузи|кофе', 'Напитки и кофе', false],
    ['обед|ужин|завтрак|кафе|ресторан|шаурм[а-яё]*|бургер[а-яё]*|пицц[а-яё]*|суши|лапш[а-яё]*|фо|перекус|еда', 'Обед и кафе', false],
    ['такси|граб|grab|яндекс\\s*го|gg', 'Такси', false],
    ['продукт[а-яё]*|магазин|супермаркет|mega\\s*market', 'Продукты', true],
    ['аптек[а-яё]*|лекарств[а-яё]*', 'Аптека и здоровье', true],
    ['бензин|байк', 'Байк / Транспорт', true],
    ['аренд[а-яё]*|квартир[а-яё]*|жиль[её]|коммуналк[а-яё]*', 'Жилье и аренда', true],
    ['интернет|связь|симк[а-яё]*|icloud|подписк[а-яё]*', 'Связь и подписки', true],
    ['стрижк[а-яё]*|барбер[а-яё]*|одежд[а-яё]*|обувь|быт[а-яё]*|прачечн[а-яё]*|доставк[а-яё]*|переезд[а-яё]*', 'Покупки и быт', false],
    ['пиво|вино|алкогол[а-яё]*', 'Алкоголь и бар', false],
    ['кино|игр[а-яё]*|развлечен[а-яё]*|бар|клуб', 'Развлечения', false],
    ['сигарет[а-яё]*', 'Сигареты', false]
  ];
  for (const [pattern, cat, isBase] of kwMap) {
    if (new RegExp(`${B_L}(?:${pattern})${B_R}`, 'i').test(norm)) {
      const m = extractMoney(norm, defaultCur);
      if (m && m.amount > 0) {
        return { type: 'expense', amount: m.amount, currency: m.currency, category: cat, comment: orig, is_baseline: isBase };
      }
    }
  }

  // 5. Явный расход по глаголу или ведущему минусу
  const hasExpVerb = new RegExp(`${B_L}(потратил[аи]?|купил[аи]?|оплатил[аи]?|заплатил[аи]?|минус)${B_R}`, 'i').test(norm) || /^-\s*\d/.test(norm);
  if (hasExpVerb) {
    const m = extractMoney(norm, defaultCur);
    if (m && m.amount > 0) {
      const desc = `${norm.slice(0, m.spanStart)} ${norm.slice(m.spanEnd)}`
        .replace(/^\s*-\s*/, '')
        .replace(new RegExp(`${B_L}(?:потратил[аи]?|купил[аи]?|оплатил[аи]?|заплатил[аи]?|минус)${B_R}`, 'gi'), ' ')
        .replace(/\bна\s*$/i, '')
        .replace(/^[\s—\-–:=.,!]+|[\s—\-–:=.,!]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      return { type: 'expense', amount: m.amount, currency: m.currency, category: 'Разное', comment: desc || orig, is_baseline: false };
    }
  }

  return null;
}

export function buildQuickExpenseFallback(text: string, defaultCur: CurrencyCode = 'VND'): ParsedOperation | null {
  const orig = String(text || '').trim();
  if (!orig || orig.startsWith('/')) return null;
  const norm = replaceRuWords(orig);
  const B_L = '(?:^|[^A-Za-zА-Яа-яЁё0-9])';
  const B_R = '(?=$|[^A-Za-zА-Яа-яЁё0-9])';
  if (
    new RegExp(
      `${B_L}(баланс|долг[а-яё]*|занял[а-яё]*|одолжил[а-яё]*|займ[а-яё]*|заем[а-яё]*|вернул[аи]?|отдал[аи]?|цель|копилк[а-яё]*|отложил[а-яё]*|обменял[а-яё]*|поменял[а-яё]*|пришл[аио]|поступил[аио]?|получил[аи]?|зарплат[а-яё]*|пополн[а-яё]*)${B_R}`,
      'i'
    ).test(norm)
  ) {
    return null;
  }
  const m = extractMoney(norm, defaultCur);
  if (!m || m.amount <= 0) return null;
  const rest = `${norm.slice(0, m.spanStart)} ${norm.slice(m.spanEnd)}`.replace(/[^\wА-Яа-яЁё\s\-]/g, ' ').trim();
  const words = rest ? rest.split(/\s+/).filter(Boolean) : [];
  if (words.length >= 1 && words.length <= 6) {
    return { type: 'expense', amount: m.amount, currency: m.currency, category: 'Разное', comment: orig, is_baseline: false };
  }
  return null;
}
