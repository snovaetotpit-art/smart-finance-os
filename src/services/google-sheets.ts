import {
  computeCategoryBreakdown,
  computeCashflowForecast,
  computeHorizonAndFreeDays,
  type CashflowPlan,
  type SheetTransaction
} from '../core/budget.js';
import {
  convertCurrency,
  fetchLiveRates,
  normalizeCurrencyCode,
  SUPPORTED_CURRENCIES,
  type CurrencyRates
} from '../core/currencies.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

export const SHEET_HEADERS = {
  Transactions: ['ID', 'Дата', 'Время', 'Тип', 'Категория', 'Сумма', 'Валюта', 'Сумма_RUB', 'Баланс_После', 'Комментарий', 'Источник', 'Статус'],
  Settings: ['Ключ', 'Значение', 'Описание'],
  Goals: ['ID', 'Название_Цели', 'Целевая_Сумма', 'Валюта', 'Накоплено', 'Прогресс_%', 'Дедлайн', 'Отчисление_%', 'Приоритет', 'Статус'],
  Debts_Loans: ['ID', 'Дата', 'Тип', 'Контрагент', 'Сумма_Исходная', 'Валюта', 'Сумма_Выплачено', 'Остаток', 'Срок_Возврата', 'Условие_Заметка', 'Статус', 'Напомнить', 'Дата_Напоминания', 'Статус_Напоминания']
};

export interface GoalRecord {
  id: string;
  name: string;
  target: number;
  currency: string;
  saved: number;
  progressPct: number;
  deadline: string;
  sharePct: number;
  priority: string;
  status: string;
}

export interface DebtRecord {
  rowNumber: number;
  id: string;
  date: string;
  type: 'borrow' | 'lend';
  counterparty: string;
  originalAmount: number;
  currency: string;
  paidAmount: number;
  remaining: number;
  dueDate: string;
  note: string;
  status: string;
}

export interface AccountBasket {
  id: string;
  name: string;
  currency: string;
  balance: number;
}

export interface DashboardState {
  connected: boolean;
  spreadsheetId: string;
  primaryCurrency: string;
  budgetModel: string;
  targetDate: string;
  balances: Record<string, number>;
  totals: Record<string, number>;
  rates: CurrencyRates;
  limits: Record<string, number>;
  cashflow: CashflowPlan;
  cashflowForecast: ReturnType<typeof computeCashflowForecast>;
  accounts: AccountBasket[];
  expenseBreakdown: ReturnType<typeof computeCategoryBreakdown>;
  incomeBreakdown: ReturnType<typeof computeCategoryBreakdown>;
  horizon: ReturnType<typeof computeHorizonAndFreeDays>;
  goals: GoalRecord[];
  debts: DebtRecord[];
  transactions: SheetTransaction[];
}

async function sheetsFetch(
  accessToken: string,
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch
) {
  const res = await fetchImpl(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Non-JSON error
  }
  if (!res.ok) {
    const errObj = json.error as { message?: string } | undefined;
    throw new Error(errObj?.message || `Google Sheets HTTP ${res.status}`);
  }
  return json;
}

export async function createUserSpreadsheet(
  accessToken: string,
  title = 'Smart Finance OS — Личный капитал',
  primaryCurrency = 'VND',
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const created = (await sheetsFetch(
    accessToken,
    SHEETS_API,
    {
      method: 'POST',
      body: JSON.stringify({
        properties: { title, locale: 'ru_RU', timeZone: 'Asia/Ho_Chi_Minh' },
        sheets: [
          { properties: { title: 'Transactions', gridProperties: { frozenRowCount: 1 } } },
          { properties: { title: 'Settings', gridProperties: { frozenRowCount: 1 } } },
          { properties: { title: 'Goals', gridProperties: { frozenRowCount: 1 } } },
          { properties: { title: 'Debts_Loans', gridProperties: { frozenRowCount: 1 } } }
        ]
      })
    },
    fetchImpl
  )) as { spreadsheetId: string };

  const ssId = created.spreadsheetId;
  const defaultTarget = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
  const settingsRows = [
    SHEET_HEADERS.Settings,
    ['PRIMARY_CURRENCY', primaryCurrency, 'Основная валюта отображения'],
    ['ACTIVE_BUDGET_MODEL', '70/20/10', 'Активная формула распределения'],
    ['TARGET_DATE', defaultTarget, 'Целевая дата горизонта баланса'],
    ['BALANCES_JSON', JSON.stringify({ [primaryCurrency]: 0 }), 'Остатки по валютам'],
    ['RATES_JSON', '{}', 'Ручные оверрайды курсов к USD'],
    ['BUDGET_LIMITS_JSON', JSON.stringify({ 'Еда': 5000000, 'Кофе': 1000000, 'Такси': 1500000 }), 'Месячные лимиты категорий'],
    ['CASHFLOW_JSON', JSON.stringify({ incomes: [], expenses: [] }), 'План доходов и расходов'],
    ['ACCOUNTS_JSON', JSON.stringify([{ id: 'main', name: 'Основной кошелёк', currency: primaryCurrency, balance: 0 }]), 'Счета и корзины']
  ];

  await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${ssId}/values:batchUpdate`,
    {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: 'Transactions!A1:L1', values: [SHEET_HEADERS.Transactions] },
          { range: `Settings!A1:C${settingsRows.length}`, values: settingsRows },
          { range: 'Goals!A1:J1', values: [SHEET_HEADERS.Goals] },
          { range: 'Debts_Loans!A1:N1', values: [SHEET_HEADERS.Debts_Loans] }
        ]
      })
    },
    fetchImpl
  );

  return ssId;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function readRawSheets(
  accessToken: string,
  spreadsheetId: string,
  fetchImpl: typeof fetch = fetch
) {
  const ranges = ['Transactions!A1:L500', 'Settings!A1:C50', 'Goals!A1:J100', 'Debts_Loans!A1:N100'];
  const qs = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join('&');
  const res = (await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values:batchGet?${qs}`,
    { method: 'GET' },
    fetchImpl
  )) as { valueRanges?: Array<{ values?: string[][] }> };
  const vr = res.valueRanges || [];
  return {
    txRows: vr[0]?.values || [],
    settingsRows: vr[1]?.values || [],
    goalRows: vr[2]?.values || [],
    debtRows: vr[3]?.values || []
  };
}

export async function upsertSetting(
  accessToken: string,
  spreadsheetId: string,
  key: string,
  value: string,
  desc = '',
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const res = (await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values/Settings!A1:C100`,
    { method: 'GET' },
    fetchImpl
  )) as { values?: string[][] };
  const rows = res.values || [];
  let rowIdx = -1;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === key) {
      rowIdx = i + 1;
      break;
    }
  }
  if (rowIdx > 0) {
    await sheetsFetch(
      accessToken,
      `${SHEETS_API}/${spreadsheetId}/values/Settings!B${rowIdx}?valueInputOption=USER_ENTERED`,
      { method: 'PUT', body: JSON.stringify({ values: [[value]] }) },
      fetchImpl
    );
  } else {
    await sheetsFetch(
      accessToken,
      `${SHEETS_API}/${spreadsheetId}/values/Settings!A1:C1:append?valueInputOption=USER_ENTERED`,
      { method: 'POST', body: JSON.stringify({ values: [[key, value, desc]] }) },
      fetchImpl
    );
  }
}

export async function loadDashboardState(
  accessToken: string,
  spreadsheetId: string,
  primaryCurrencyFallback = 'VND',
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
): Promise<DashboardState> {
  const { txRows, settingsRows, goalRows, debtRows } = await readRawSheets(accessToken, spreadsheetId, fetchImpl);

  const settingsMap: Record<string, string> = {};
  for (let i = 1; i < settingsRows.length; i++) {
    const k = String(settingsRows[i][0] || '').trim();
    if (k) settingsMap[k] = String(settingsRows[i][1] ?? '');
  }

  const primaryCurrency = normalizeCurrencyCode(settingsMap.PRIMARY_CURRENCY || primaryCurrencyFallback, 'VND');
  const budgetModel = settingsMap.ACTIVE_BUDGET_MODEL || '70/20/10';
  const targetDate = settingsMap.TARGET_DATE || new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
  const balances = parseJsonSafe<Record<string, number>>(settingsMap.BALANCES_JSON, { [primaryCurrency]: 0 });
  const rateOverrides = parseJsonSafe<Record<string, number>>(settingsMap.RATES_JSON, {});
  const limits = parseJsonSafe<Record<string, number>>(settingsMap.BUDGET_LIMITS_JSON, {});
  const cashflow = parseJsonSafe<CashflowPlan>(settingsMap.CASHFLOW_JSON, { incomes: [], expenses: [] });
  const accounts = parseJsonSafe<AccountBasket[]>(settingsMap.ACCOUNTS_JSON, []);

  const rates = skipLiveRates
    ? (await import('../core/currencies.js')).mergeRates(rateOverrides)
    : await fetchLiveRates(rateOverrides);

  const transactions: SheetTransaction[] = [];
  for (let i = 1; i < txRows.length; i++) {
    const r = txRows[i];
    if (!r || !r[0]) continue;
    transactions.push({
      id: String(r[0]),
      date: String(r[1] || ''),
      time: String(r[2] || ''),
      type: String(r[3] || ''),
      category: String(r[4] || 'Разное'),
      amount: Number(String(r[5] || '0').replace(/\s/g, '').replace(',', '.')) || 0,
      currency: normalizeCurrencyCode(r[6], primaryCurrency),
      amountRub: Number(r[7] || 0) || 0,
      balanceAfter: Number(r[8] || 0) || 0,
      comment: String(r[9] || ''),
      source: String(r[10] || ''),
      status: String(r[11] || 'active').toLowerCase()
    });
  }

  let totalUsd = 0;
  for (const [cur, val] of Object.entries(balances)) {
    totalUsd += convertCurrency(Number(val || 0), cur, 'USD', rates);
  }
  const totals: Record<string, number> = {};
  for (const c of SUPPORTED_CURRENCIES) {
    totals[c] = convertCurrency(totalUsd, 'USD', c, rates);
  }

  const goals: GoalRecord[] = [];
  for (let i = 1; i < goalRows.length; i++) {
    const r = goalRows[i];
    if (!r || !r[0]) continue;
    const target = Number(r[2] || 0);
    const saved = Number(r[4] || 0);
    goals.push({
      id: String(r[0]),
      name: String(r[1] || ''),
      target,
      currency: normalizeCurrencyCode(r[3], primaryCurrency),
      saved,
      progressPct: target > 0 ? Math.min(100, Number(((saved / target) * 100).toFixed(1))) : 0,
      deadline: String(r[6] || ''),
      sharePct: Number(r[7] || 0),
      priority: String(r[8] || 'normal'),
      status: String(r[9] || 'active')
    });
  }

  const debts: DebtRecord[] = [];
  for (let i = 1; i < debtRows.length; i++) {
    const r = debtRows[i];
    if (!r || !r[0]) continue;
    const orig = Number(r[4] || 0);
    const paid = Number(r[6] || 0);
    const rem = r[7] !== undefined && r[7] !== '' ? Number(r[7]) : Math.max(0, orig - paid);
    debts.push({
      rowNumber: i + 1,
      id: String(r[0]),
      date: String(r[1] || ''),
      type: String(r[2]).toLowerCase() === 'lend' ? 'lend' : 'borrow',
      counterparty: String(r[3] || ''),
      originalAmount: orig,
      currency: normalizeCurrencyCode(r[5], primaryCurrency),
      paidAmount: paid,
      remaining: rem,
      dueDate: String(r[8] || ''),
      note: String(r[9] || ''),
      status: String(r[10] || 'active').toLowerCase()
    });
  }

  const expenseBreakdown = computeCategoryBreakdown(transactions, limits, primaryCurrency, rates, 'expense');
  const incomeBreakdown = computeCategoryBreakdown(transactions, limits, primaryCurrency, rates, 'income');
  const horizon = computeHorizonAndFreeDays(totals[primaryCurrency] || 0, targetDate, transactions, rates, primaryCurrency);
  const cashflowForecast = computeCashflowForecast(cashflow, primaryCurrency, rates);

  return {
    connected: true,
    spreadsheetId,
    primaryCurrency,
    budgetModel,
    targetDate,
    balances,
    totals,
    rates,
    limits,
    cashflow,
    cashflowForecast,
    accounts,
    expenseBreakdown,
    incomeBreakdown,
    horizon,
    goals,
    debts,
    transactions: transactions.filter((t) => t.status !== 'deleted').reverse().slice(0, 30)
  };
}

export async function appendTransaction(
  accessToken: string,
  spreadsheetId: string,
  input: {
    kind: 'income' | 'expense' | 'balance_set';
    amount: number;
    currency: string;
    category: string;
    comment: string;
    source?: string;
    primaryCurrencyFallback?: string;
  },
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
) {
  const state = await loadDashboardState(accessToken, spreadsheetId, input.primaryCurrencyFallback || 'VND', fetchImpl, skipLiveRates);
  const cur = normalizeCurrencyCode(input.currency, normalizeCurrencyCode(state.primaryCurrency, 'VND'));
  const amt = Math.abs(Number(input.amount || 0));
  const balances = { ...state.balances };

  let newBal = Number(balances[cur] || 0);
  if (input.kind === 'balance_set') {
    newBal = amt;
  } else if (input.kind === 'income') {
    newBal += amt;
  } else {
    newBal -= amt;
  }
  balances[cur] = newBal;

  const now = new Date();
  const txId = `TX-${Math.floor(now.getTime() / 1000)}-${Math.floor(Math.random() * 90 + 10)}`;
  const dStr = now.toISOString().slice(0, 10);
  const tStr = now.toISOString().slice(11, 19);
  const typeLabel = input.kind === 'balance_set' ? 'Корректировка' : input.kind === 'income' ? 'Доход' : 'Расход';
  const amtRub = Number(convertCurrency(amt, cur, 'RUB', state.rates).toFixed(2));

  const row = [
    txId,
    dStr,
    tStr,
    typeLabel,
    input.category,
    amt,
    cur,
    amtRub,
    newBal,
    input.comment,
    input.source || 'Telegram',
    'active'
  ];

  await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values/Transactions!A1:L1:append?valueInputOption=USER_ENTERED`,
    { method: 'POST', body: JSON.stringify({ values: [row] }) },
    fetchImpl
  );
  await upsertSetting(accessToken, spreadsheetId, 'BALANCES_JSON', JSON.stringify(balances), 'Остатки по валютам', fetchImpl);

  return { txId, currency: cur, amount: amt, newBalance: newBal, balances };
}

export async function deleteTransactionById(
  accessToken: string,
  spreadsheetId: string,
  txId?: string,
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
) {
  const { txRows } = await readRawSheets(accessToken, spreadsheetId, fetchImpl);
  let targetRowIdx = -1;
  let targetRow: string[] | null = null;

  for (let i = txRows.length - 1; i >= 1; i--) {
    const r = txRows[i];
    if (!r || !r[0]) continue;
    const status = String(r[11] || 'active').toLowerCase();
    if (status === 'deleted') continue;
    if (!txId || String(r[0]) === txId) {
      targetRowIdx = i + 1;
      targetRow = r;
      break;
    }
  }

  if (!targetRow || targetRowIdx < 2) {
    return { success: false as const, error: 'Активная транзакция для удаления не найдена' };
  }

  const state = await loadDashboardState(accessToken, spreadsheetId, 'VND', fetchImpl, skipLiveRates);
  const balances = { ...state.balances };
  const cur = normalizeCurrencyCode(targetRow[6], normalizeCurrencyCode(state.primaryCurrency, 'VND'));
  const amt = Math.abs(Number(targetRow[5] || 0));
  const typeLabel = String(targetRow[3] || '');

  if (typeLabel === 'Доход') {
    balances[cur] = Number(balances[cur] || 0) - amt;
  } else if (typeLabel === 'Расход') {
    balances[cur] = Number(balances[cur] || 0) + amt;
  }

  await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values/Transactions!L${targetRowIdx}?valueInputOption=USER_ENTERED`,
    { method: 'PUT', body: JSON.stringify({ values: [['deleted']] }) },
    fetchImpl
  );
  await upsertSetting(accessToken, spreadsheetId, 'BALANCES_JSON', JSON.stringify(balances), 'Остатки по валютам', fetchImpl);

  return {
    success: true as const,
    deletedId: String(targetRow[0]),
    type: typeLabel,
    amount: amt,
    currency: cur,
    comment: String(targetRow[9] || targetRow[4] || ''),
    balances
  };
}

export async function addDebtRecord(
  accessToken: string,
  spreadsheetId: string,
  input: {
    debtType: 'borrow' | 'lend';
    counterparty: string;
    amount: number;
    currency: string;
    dueDate?: string;
    note?: string;
  },
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
) {
  const state = await loadDashboardState(accessToken, spreadsheetId, 'VND', fetchImpl, skipLiveRates);
  const cur = normalizeCurrencyCode(input.currency, normalizeCurrencyCode(state.primaryCurrency, 'VND'));
  const amt = Math.abs(Number(input.amount || 0));
  const balances = { ...state.balances };
  balances[cur] = Number(balances[cur] || 0) + (input.debtType === 'borrow' ? amt : -amt);

  const debtId = `DL-${Math.floor(Date.now() / 1000)}`;
  const dStr = new Date().toISOString().slice(0, 10);
  const row = [
    debtId,
    dStr,
    input.debtType,
    input.counterparty,
    amt,
    cur,
    0,
    amt,
    input.dueDate || '',
    input.note || '',
    'active',
    'TRUE',
    input.dueDate || '',
    'pending'
  ];

  await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values/Debts_Loans!A1:N1:append?valueInputOption=USER_ENTERED`,
    { method: 'POST', body: JSON.stringify({ values: [row] }) },
    fetchImpl
  );
  await upsertSetting(accessToken, spreadsheetId, 'BALANCES_JSON', JSON.stringify(balances), 'Остатки по валютам', fetchImpl);

  return { debtId, currency: cur, amount: amt, balances };
}

export async function repayDebtRecord(
  accessToken: string,
  spreadsheetId: string,
  input: {
    debtId?: string;
    counterparty?: string;
    direction?: 'out' | 'in';
    amount: number;
    currency: string;
  },
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
) {
  const state = await loadDashboardState(accessToken, spreadsheetId, 'VND', fetchImpl, skipLiveRates);
  const dir = input.direction || 'out';
  const targetType = dir === 'out' ? 'borrow' : 'lend';
  const qName = (input.counterparty || '').trim().toLowerCase();

  let matched: DebtRecord | undefined;
  if (input.debtId) {
    matched = state.debts.find((d) => d.id === input.debtId && d.status !== 'repaid' && d.remaining > 0);
  } else if (qName) {
    matched = state.debts.find(
      (d) =>
        d.type === targetType &&
        d.status !== 'repaid' &&
        d.status !== 'closed' &&
        d.remaining > 0 &&
        (d.counterparty.toLowerCase().includes(qName.slice(0, 3)) || qName.includes(d.counterparty.toLowerCase().slice(0, 3)))
    );
  }

  const amt = Math.abs(Number(input.amount || 0));
  const cur = normalizeCurrencyCode(input.currency || matched?.currency, normalizeCurrencyCode(state.primaryCurrency, 'VND'));

  if (matched) {
    const applied = Math.min(amt, matched.remaining);
    const newPaid = matched.paidAmount + applied;
    const newRem = Math.max(0, matched.remaining - applied);
    const newStatus = newRem <= 0 ? 'repaid' : 'active';
    await sheetsFetch(
      accessToken,
      `${SHEETS_API}/${spreadsheetId}/values/Debts_Loans!G${matched.rowNumber}:K${matched.rowNumber}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        body: JSON.stringify({
          values: [[newPaid, newRem, matched.dueDate, matched.note, newStatus]]
        })
      },
      fetchImpl
    );

    const txRes = await appendTransaction(
      accessToken,
      spreadsheetId,
      {
        kind: matched.type === 'borrow' ? 'expense' : 'income',
        amount: amt,
        currency: cur,
        category: matched.type === 'borrow' ? 'Возврат долга' : 'Возврат займа',
        comment: `${matched.type === 'borrow' ? 'Возврат долга' : 'Возврат займа'}: ${matched.counterparty} (#${matched.id})`,
        source: 'Telegram'
      },
      fetchImpl,
      skipLiveRates
    );

    return { matched: true, debtId: matched.id, counterparty: matched.counterparty, remaining: newRem, status: newStatus, balances: txRes.balances };
  }

  const txRes = await appendTransaction(
    accessToken,
    spreadsheetId,
    {
      kind: dir === 'out' ? 'expense' : 'income',
      amount: amt,
      currency: cur,
      category: dir === 'out' ? 'Возврат долга' : 'Возврат займа',
      comment: `${dir === 'out' ? 'Возврат долга' : 'Возврат займа от'}: ${input.counterparty || 'Контрагент'}`,
      source: 'Telegram'
    },
    fetchImpl,
    skipLiveRates
  );
  return { matched: false, counterparty: input.counterparty || 'Контрагент', remaining: 0, status: 'tx_only', balances: txRes.balances };
}

export async function addGoalRecord(
  accessToken: string,
  spreadsheetId: string,
  input: { name: string; target: number; currency: string; deadline?: string; sharePct?: number },
  fetchImpl: typeof fetch = fetch
) {
  const goalId = `GL-${Math.floor(Date.now() / 1000)}`;
  const row = [goalId, input.name, input.target, input.currency.toUpperCase(), 0, 0, input.deadline || '', input.sharePct || 10, 'normal', 'active'];
  await sheetsFetch(
    accessToken,
    `${SHEETS_API}/${spreadsheetId}/values/Goals!A1:J1:append?valueInputOption=USER_ENTERED`,
    { method: 'POST', body: JSON.stringify({ values: [row] }) },
    fetchImpl
  );
  return goalId;
}

export async function depositGoalRecord(
  accessToken: string,
  spreadsheetId: string,
  input: { goalId?: string; goalName?: string; amount: number; currency: string },
  fetchImpl: typeof fetch = fetch,
  skipLiveRates = false
) {
  const { goalRows } = await readRawSheets(accessToken, spreadsheetId, fetchImpl);
  let rowIdx = -1;
  let targetGoal: string[] | null = null;
  const qName = (input.goalName || '').trim().toLowerCase();

  for (let i = 1; i < goalRows.length; i++) {
    const r = goalRows[i];
    if (!r || !r[0]) continue;
    if ((input.goalId && r[0] === input.goalId) || (qName && String(r[1] || '').toLowerCase().includes(qName))) {
      rowIdx = i + 1;
      targetGoal = r;
      break;
    }
  }

  if (targetGoal && rowIdx > 1) {
    const targetAmt = Number(targetGoal[2] || 0);
    const nextSaved = Number(targetGoal[4] || 0) + Math.abs(input.amount);
    const pct = targetAmt > 0 ? Math.min(100, Number(((nextSaved / targetAmt) * 100).toFixed(1))) : 0;
    await sheetsFetch(
      accessToken,
      `${SHEETS_API}/${spreadsheetId}/values/Goals!E${rowIdx}:F${rowIdx}?valueInputOption=USER_ENTERED`,
      { method: 'PUT', body: JSON.stringify({ values: [[nextSaved, pct]] }) },
      fetchImpl
    );
  }

  return appendTransaction(
    accessToken,
    spreadsheetId,
    {
      kind: 'expense',
      amount: input.amount,
      currency: input.currency,
      category: 'Финансовая цель',
      comment: `Отложено на цель: ${targetGoal?.[1] || input.goalName || 'Копилка'}`,
      source: 'Telegram'
    },
    fetchImpl,
    skipLiveRates
  );
}
