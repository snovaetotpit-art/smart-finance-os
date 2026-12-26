import { convertCurrency, formatMoney, type CurrencyRates } from './currencies.js';

export interface BudgetShare {
  category: string;
  pct: number;
  icon: string;
}

export interface BudgetModelDef {
  name: string;
  desc: string;
  shares: BudgetShare[];
}

export const BUDGET_MODELS: Record<string, BudgetModelDef> = {
  '70/20/10': {
    name: '70 / 20 / 10 (Сбалансированная)',
    desc: '70% на жизнь, 20% на подушку и цели, 10% на развитие и инвестиции',
    shares: [
      { category: 'Жизнь и текущие расходы', pct: 70, icon: '🛒' },
      { category: 'Финансовые цели и подушка', pct: 20, icon: '🎯' },
      { category: 'Развитие и инвестиции', pct: 10, icon: '🚀' }
    ]
  },
  '50/30/20': {
    name: '50 / 30 / 20 (Элизабет Уоррен)',
    desc: '50% базовые потребности, 30% желания, 20% сбережения',
    shares: [
      { category: 'Базовые потребности (Needs)', pct: 50, icon: '🏠' },
      { category: 'Качество жизни (Wants)', pct: 30, icon: '🎉' },
      { category: 'Сбережения и цели (Savings)', pct: 20, icon: '🏦' }
    ]
  },
  '60/20/20': {
    name: '60 / 20 / 20 (Устойчивый рост)',
    desc: '60% жизнь, 20% накопления и цели, 20% долги/инвестиции',
    shares: [
      { category: 'Жизнь и обязательства', pct: 60, icon: '📋' },
      { category: 'Цели и резерв', pct: 20, icon: '🛡' },
      { category: 'Инвестиции и рост', pct: 20, icon: '📈' }
    ]
  },
  '80/20': {
    name: '80 / 20 (Сначала заплати себе)',
    desc: '20% сразу в накопления, 80% на свободную жизнь',
    shares: [
      { category: 'Свободные траты на жизнь', pct: 80, icon: '💳' },
      { category: 'Сбережения и инвестиции', pct: 20, icon: '💰' }
    ]
  },
  jars: {
    name: '6 кувшинов (Т. Харв Экер)',
    desc: '55% база, 10% свобода, 10% покупки, 10% обучение, 10% отдых, 5% подарки',
    shares: [
      { category: 'Необходимости (NEC)', pct: 55, icon: '🍞' },
      { category: 'Финансовая свобода (FFA)', pct: 10, icon: '💎' },
      { category: 'Крупные покупки (LTSS)', pct: 10, icon: '🏖' },
      { category: 'Образование (EDU)', pct: 10, icon: '📚' },
      { category: 'Развлечения (PLAY)', pct: 10, icon: '🎮' },
      { category: 'Подарки и помощь (GIVE)', pct: 5, icon: '🎁' }
    ]
  }
};

export function calculateIncomeAllocation(amount: number, currency: string, modelKey = '70/20/10') {
  const model = BUDGET_MODELS[modelKey] || BUDGET_MODELS['70/20/10'];
  return {
    modelKey,
    modelName: model.name,
    allocations: model.shares.map((s) => {
      const val = (amount * s.pct) / 100;
      return {
        category: s.category,
        pct: s.pct,
        icon: s.icon,
        amount: val,
        formatted: formatMoney(val, currency)
      };
    })
  };
}

export interface SheetTransaction {
  id: string;
  date: string;
  time: string;
  type: string; // 'Доход' | 'Расход' | 'Корректировка' | 'Обмен'
  category: string;
  amount: number;
  currency: string;
  amountRub: number;
  balanceAfter: number;
  comment: string;
  source: string;
  status: string; // 'active' | 'deleted'
}

export interface CategorySlice {
  category: string;
  amount: number;
  pct: number;
  limit: number;
  overrun: number;
  limitPct: number;
  isExceeded: boolean;
}

export function computeCategoryBreakdown(
  txs: SheetTransaction[],
  limits: Record<string, number>,
  targetCurrency: string,
  rates: CurrencyRates,
  kind: 'expense' | 'income' = 'expense',
  monthPrefix?: string
): { total: number; slices: CategorySlice[]; exceeded: CategorySlice[] } {
  const targetType = kind === 'income' ? 'Доход' : 'Расход';
  const map: Record<string, number> = {};
  let total = 0;

  for (const tx of txs) {
    if (tx.status === 'deleted') continue;
    if (tx.type !== targetType) continue;
    if (monthPrefix && !tx.date.startsWith(monthPrefix)) continue;
    const conv = convertCurrency(Math.abs(tx.amount), tx.currency, targetCurrency, rates);
    map[tx.category] = (map[tx.category] || 0) + conv;
    total += conv;
  }

  const allCats = new Set([...Object.keys(map), ...(kind === 'expense' ? Object.keys(limits) : [])]);
  const slices: CategorySlice[] = [];

  for (const cat of allCats) {
    const amt = map[cat] || 0;
    const lim = kind === 'expense' ? Number(limits[cat] || 0) : 0;
    if (amt <= 0 && lim <= 0) continue;
    const pct = total > 0 ? Number(((amt / total) * 100).toFixed(1)) : 0;
    const overrun = lim > 0 && amt > lim ? amt - lim : 0;
    const limitPct = lim > 0 ? Number(((amt / lim) * 100).toFixed(1)) : 0;
    slices.push({
      category: cat,
      amount: amt,
      pct,
      limit: lim,
      overrun,
      limitPct,
      isExceeded: overrun > 0
    });
  }

  slices.sort((a, b) => b.amount - a.amount);
  const exceeded = slices.filter((s) => s.isExceeded);
  return { total, slices, exceeded };
}

export function computeHorizonAndFreeDays(
  totalCashInPrimary: number,
  targetDateStr: string,
  txs: SheetTransaction[],
  rates: CurrencyRates,
  primaryCurrency: string,
  todayStr?: string
) {
  const today = todayStr ? new Date(`${todayStr}T00:00:00Z`) : new Date();
  const todayIso = today.toISOString().slice(0, 10);

  let daysLeft = 14;
  if (/^\d{4}-\d{2}-\d{2}$/.test(targetDateStr)) {
    const target = new Date(`${targetDateStr}T00:00:00Z`);
    const diff = Math.ceil((target.getTime() - new Date(`${todayIso}T00:00:00Z`).getTime()) / 86400_000) + 1;
    daysLeft = Math.max(1, diff);
  }

  const dailyLimit = Math.max(0, totalCashInPrimary) / daysLeft;

  const spendMap: Record<string, number> = {};
  for (const tx of txs) {
    if (tx.status === 'deleted' || tx.type !== 'Расход') continue;
    const val = convertCurrency(Math.abs(tx.amount), tx.currency, primaryCurrency, rates);
    spendMap[tx.date] = (spendMap[tx.date] || 0) + val;
  }

  const todaySpent = spendMap[todayIso] || 0;
  const calendar: Array<{ date: string; spent: number; isFreeDay: boolean }> = [];
  let freeDaysCount14 = 0;
  for (let i = 13; i >= 0; i--) {
    const d = new Date(new Date(`${todayIso}T00:00:00Z`).getTime() - i * 86400_000);
    const iso = d.toISOString().slice(0, 10);
    const sp = spendMap[iso] || 0;
    const isFreeDay = sp === 0;
    if (isFreeDay) freeDaysCount14++;
    calendar.push({ date: iso, spent: sp, isFreeDay });
  }

  let freeDaysStreak = 0;
  for (let i = calendar.length - 1; i >= 0; i--) {
    if (calendar[i].isFreeDay) freeDaysStreak++;
    else break;
  }

  return {
    todayIso,
    targetDate: targetDateStr,
    daysLeft,
    dailyLimit,
    todaySpent,
    remainingToday: dailyLimit - todaySpent,
    freeDaysCount14,
    freeDaysStreak,
    calendar
  };
}

export interface CashflowItem {
  id: string;
  title: string;
  amount: number;
  currency: string;
  dayOfMonth: number;
  flexible?: boolean;
}

export interface CashflowPlan {
  incomes: CashflowItem[];
  expenses: CashflowItem[];
}

export function computeCashflowForecast(
  plan: CashflowPlan,
  targetCurrency: string,
  rates: CurrencyRates
) {
  let plannedIncome = 0;
  let plannedExpense = 0;
  let fixedExpense = 0;
  let flexibleExpense = 0;

  for (const inc of plan.incomes || []) {
    plannedIncome += convertCurrency(Number(inc.amount || 0), inc.currency || targetCurrency, targetCurrency, rates);
  }
  for (const exp of plan.expenses || []) {
    const v = convertCurrency(Number(exp.amount || 0), exp.currency || targetCurrency, targetCurrency, rates);
    plannedExpense += v;
    if (exp.flexible) flexibleExpense += v;
    else fixedExpense += v;
  }

  return {
    plannedIncome,
    plannedExpense,
    fixedExpense,
    flexibleExpense,
    netMonthlySurplus: plannedIncome - plannedExpense
  };
}
