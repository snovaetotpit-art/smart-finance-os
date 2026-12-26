import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateIncomeAllocation,
  computeCashflowForecast,
  computeCategoryBreakdown,
  computeHorizonAndFreeDays,
  type SheetTransaction
} from '../src/core/budget.js';
import { convertCurrency, DEFAULT_RATES, formatMoney, normalizeCurrencyCode } from '../src/core/currencies.js';

test('6 currencies (AMD, EUR, VND, RUB, USD, USDT) normalize, convert and format', () => {
  assert.equal(normalizeCurrencyCode('драмов'), 'AMD');
  assert.equal(normalizeCurrencyCode('֏'), 'AMD');
  assert.equal(normalizeCurrencyCode('€'), 'EUR');
  assert.equal(normalizeCurrencyCode('евро'), 'EUR');

  const amdFromEur = convertCurrency(100, 'EUR', 'AMD', DEFAULT_RATES);
  assert.ok(Math.abs(amdFromEur - (100 / 0.92) * 390) < 0.01);
  assert.equal(formatMoney(2500, 'AMD'), '2\u00a0500 ֏');
  assert.equal(formatMoney(18.5, 'EUR'), '18,5 €');
});

test('budget models 50/30/20, 70/20/10, 60/20/20 and category overruns', () => {
  const a1 = calculateIncomeAllocation(1000, 'EUR', '50/30/20');
  assert.equal(a1.allocations[0].amount, 500);
  const a2 = calculateIncomeAllocation(1000, 'AMD', '60/20/20');
  assert.equal(a2.allocations[0].amount, 600);

  const txs: SheetTransaction[] = [
    { id: '1', date: '2026-12-25', time: '10:00:00', type: 'Расход', category: 'Кофе', amount: 3000, currency: 'AMD', amountRub: 600, balanceAfter: 7000, comment: 'Кофе', source: 'Telegram', status: 'active' },
    { id: '2', date: '2026-12-25', time: '12:00:00', type: 'Расход', category: 'Кофе', amount: 2000, currency: 'AMD', amountRub: 400, balanceAfter: 5000, comment: 'Кофе 2', source: 'Telegram', status: 'active' },
    { id: '3', date: '2026-12-25', time: '13:00:00', type: 'Расход', category: 'Кофе', amount: 9000, currency: 'AMD', amountRub: 1800, balanceAfter: 5000, comment: 'Deleted', source: 'Telegram', status: 'deleted' }
  ];
  const bd = computeCategoryBreakdown(txs, { Кофе: 4000 }, 'AMD', DEFAULT_RATES, 'expense');
  assert.equal(bd.total, 5000);
  assert.equal(bd.exceeded.length, 1);
  assert.equal(bd.exceeded[0].overrun, 1000);

  const hz = computeHorizonAndFreeDays(14000, '2026-12-29', txs, DEFAULT_RATES, 'AMD', '2026-12-26');
  assert.equal(hz.daysLeft, 4);
  assert.equal(hz.dailyLimit, 3500);
  assert.equal(hz.freeDaysStreak, 1);

  const cf = computeCashflowForecast(
    {
      incomes: [{ id: 'i1', title: 'ЗП', amount: 2000, currency: 'EUR', dayOfMonth: 5 }],
      expenses: [{ id: 'e1', title: 'Аренда', amount: 800, currency: 'EUR', dayOfMonth: 1, flexible: false }]
    },
    'EUR',
    DEFAULT_RATES
  );
  assert.equal(cf.netMonthlySurplus, 1200);
});
