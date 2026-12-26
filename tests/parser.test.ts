import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQuickExpenseFallback, tryQuickParse } from '../src/core/parser.js';

test('tryQuickParse handles AMD, EUR, VND, debt_repay and 503 fallback', () => {
  const p1 = tryQuickParse('Кофе 2500 драм', 'VND');
  assert.equal(p1?.type, 'expense');
  assert.equal(p1?.amount, 2500);
  assert.equal(p1?.currency, 'AMD');

  const p2 = tryQuickParse('15к драмов такси', 'VND');
  assert.equal(p2?.type, 'expense');
  assert.equal(p2?.amount, 15000);
  assert.equal(p2?.currency, 'AMD');
  assert.equal(p2?.category, 'Такси');

  const p3 = tryQuickParse('Обед 18 евро', 'VND');
  assert.equal(p3?.type, 'expense');
  assert.equal(p3?.amount, 18);
  assert.equal(p3?.currency, 'EUR');

  const p4 = tryQuickParse('156200 донгов напитки', 'VND');
  assert.equal(p4?.type, 'expense');
  assert.equal(p4?.amount, 156200);
  assert.equal(p4?.currency, 'VND');

  const p5 = tryQuickParse('Вернул долг Питу 10к', 'VND');
  assert.equal(p5?.type, 'debt_repay');
  assert.equal(p5?.repay_direction, 'out');
  assert.equal(p5?.counterparty, 'Пит');
  assert.equal(p5?.amount, 10000);

  const p6 = tryQuickParse('Мне пришло 500€', 'VND');
  assert.equal(p6?.type, 'income');
  assert.equal(p6?.amount, 500);
  assert.equal(p6?.currency, 'EUR');

  const fb = buildQuickExpenseFallback('Странная покупка 4200 драм', 'VND');
  assert.equal(fb?.type, 'expense');
  assert.equal(fb?.amount, 4200);
  assert.equal(fb?.currency, 'AMD');
});
