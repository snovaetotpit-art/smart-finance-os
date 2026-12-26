const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
  if (typeof tg.enableClosingConfirmation === 'function') tg.enableClosingConfirmation();
  if (typeof tg.setHeaderColor === 'function') tg.setHeaderColor('#070b14');
  if (typeof tg.setBackgroundColor === 'function') tg.setBackgroundColor('#070b14');
}

const SYMBOLS = { RUB: '₽', VND: '₫', USD: '$', USDT: 'USDT', EUR: '€', AMD: '֏' };
const COLORS = ['#10b981', '#38bdf8', '#f59e0b', '#a855f7', '#ec4899', '#6366f1', '#14b8a6', '#f43f5e'];

let state = null;
let donutMode = 'expense';

function fmt(val, cur) {
  const n = Number(val || 0);
  const dec = cur === 'USD' || cur === 'USDT' || cur === 'EUR' ? 2 : 0;
  const str = Math.abs(Math.round(n * 10 ** dec) / 10 ** dec).toLocaleString('ru-RU', { maximumFractionDigits: dec });
  const sign = n < 0 ? '-' : '';
  if (cur === 'USD') return `${sign}$${str}`;
  if (cur === 'USDT') return `${sign}${str} USDT`;
  return `${sign}${str} ${SYMBOLS[cur] || cur}`;
}

function haptic(type = 'light') {
  try { tg?.HapticFeedback?.impactOccurred?.(type); } catch {}
}

async function rpc(action, payload = {}) {
  const initData = tg?.initData || '';
  const res = await fetch('/api/rpc', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': initData
    },
    body: JSON.stringify({ action, initData, ...payload })
  });
  const rawText = await res.text();
  let json = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 120)}`);
  }
  if (!res.ok || !json.success) {
    throw new Error(json.error || `RPC error ${res.status}`);
  }
  return json.data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function renderAll() {
  if (!state) return;
  if (!state.connected) {
    document.getElementById('app-view').classList.add('hidden');
    document.getElementById('onboarding-view').classList.remove('hidden');
    const btnConnect = document.getElementById('btn-connect-drive');
    const btnRetry = document.getElementById('btn-retry-init');
    btnRetry.classList.add('hidden');
    if (state.authUrl) {
      btnConnect.classList.remove('hidden');
      btnConnect.disabled = false;
      btnConnect.onclick = () => {
        haptic('medium');
        if (tg && typeof tg.openLink === 'function') {
          tg.openLink(state.authUrl, { try_instant_view: false });
        } else {
          window.open(state.authUrl, '_blank', 'noopener');
        }
      };
    } else {
      btnConnect.disabled = true;
      btnConnect.classList.add('hidden');
    }
    document.getElementById('onboarding-msg').textContent = state.error || '';
    return;
  }

  document.getElementById('onboarding-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');

  const pCur = state.primaryCurrency || 'VND';
  document.getElementById('primary-cur-select').value = pCur;
  document.getElementById('hero-total').textContent = fmt(state.totals?.[pCur] || 0, pCur);
  document.getElementById('hero-sub').textContent =
    `≈ ${fmt(state.totals?.RUB || 0, 'RUB')} • ${fmt(state.totals?.USD || 0, 'USD')} • ${fmt(state.totals?.EUR || 0, 'EUR')} • ${fmt(state.totals?.AMD || 0, 'AMD')}`;

  document.getElementById('kpi-daily-limit').textContent = fmt(state.horizon?.dailyLimit || 0, pCur);
  document.getElementById('kpi-days-left').textContent = `${state.horizon?.daysLeft || 14} дн. до ${state.targetDate}`;
  document.getElementById('kpi-free-streak').textContent = `${state.horizon?.freeDaysStreak || 0} дн.`;
  document.getElementById('kpi-free-14').textContent = `${state.horizon?.freeDaysCount14 || 0} из 14 без трат`;

  renderOverruns(pCur);
  renderBaskets();
  renderDonut(pCur);
  renderCalendar();
  renderFeed();
  renderCashflowAndLimits(pCur);
  renderGoals();
  renderDebts();
  renderCurrencyTab();
}

function renderOverruns(pCur) {
  const box = document.getElementById('overruns-box');
  const list = document.getElementById('overruns-list');
  list.replaceChildren();
  const exceeded = state.expenseBreakdown?.exceeded || [];
  if (!exceeded.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  for (const s of exceeded) {
    list.appendChild(el('div', '', `• ${s.category}: ${fmt(s.amount, pCur)} / лимит ${fmt(s.limit, pCur)} (+${fmt(s.overrun, pCur)})`));
  }
}

function renderBaskets() {
  const grid = document.getElementById('baskets-grid');
  grid.replaceChildren();
  for (const [cur, val] of Object.entries(state.balances || {})) {
    const card = el('div', 'p-2.5 rounded-xl bg-slate-900/70 border border-white/5');
    card.appendChild(el('div', 'text-[10px] text-slate-400', cur));
    card.appendChild(el('div', 'font-bold text-white mt-0.5', fmt(val, cur)));
    grid.appendChild(card);
  }
}

function renderDonut(pCur) {
  const svg = document.getElementById('donut-svg');
  const legend = document.getElementById('donut-legend');
  svg.replaceChildren();
  legend.replaceChildren();

  const bd = donutMode === 'income' ? state.incomeBreakdown : state.expenseBreakdown;
  document.getElementById('donut-total').textContent = fmt(bd?.total || 0, pCur);

  const slices = (bd?.slices || []).filter((s) => s.amount > 0);
  if (!slices.length) {
    legend.appendChild(el('div', 'col-span-2 text-slate-500', 'Пока нет операций'));
    return;
  }

  const C = 2 * Math.PI * 54;
  let offset = 0;
  slices.slice(0, 8).forEach((s, idx) => {
    const color = COLORS[idx % COLORS.length];
    const dash = (s.pct / 100) * C;
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '80');
    circle.setAttribute('cy', '80');
    circle.setAttribute('r', '54');
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke', color);
    circle.setAttribute('stroke-width', '20');
    circle.setAttribute('stroke-dasharray', `${dash} ${C}`);
    circle.setAttribute('stroke-dashoffset', String(-offset));
    circle.setAttribute('class', 'donut-seg');
    circle.addEventListener('click', () => {
      haptic('light');
      document.getElementById('donut-selected').textContent = `${s.category}: ${fmt(s.amount, pCur)} (${s.pct}%)`;
    });
    svg.appendChild(circle);
    offset += dash;

    const item = el('div', 'flex items-center gap-1.5 truncate');
    const dot = el('span', 'w-2 h-2 rounded-full shrink-0');
    dot.style.background = color;
    item.appendChild(dot);
    item.appendChild(el('span', 'truncate', `${s.category} (${s.pct}%)`));
    legend.appendChild(item);
  });
}

function renderCalendar() {
  const cal = document.getElementById('free-calendar');
  cal.replaceChildren();
  for (const day of state.horizon?.calendar || []) {
    const box = el(
      'div',
      `p-1.5 rounded-lg border ${day.isFreeDay ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300' : 'bg-slate-900/70 border-white/5 text-slate-400'}`
    );
    box.appendChild(el('div', 'font-bold', day.date.slice(8)));
    box.appendChild(el('div', 'text-[9px]', day.isFreeDay ? '0' : '•'));
    cal.appendChild(box);
  }
}

function renderFeed() {
  const feed = document.getElementById('tx-feed');
  feed.replaceChildren();
  const list = state.transactions || [];
  if (!list.length) {
    feed.appendChild(el('div', 'py-3 text-slate-500', 'Операций пока нет'));
    return;
  }
  for (const tx of list) {
    const row = el('div', 'py-2.5 flex items-center justify-between gap-2');
    const left = el('div', 'min-w-0');
    left.appendChild(el('div', 'font-medium text-white truncate', `${tx.category} — ${tx.comment || tx.date}`));
    left.appendChild(el('div', 'text-[10px] text-slate-400 font-mono-num', `${tx.date} ${tx.time} • ${tx.source}`));
    const right = el('div', 'flex items-center gap-2 shrink-0');
    const sign = tx.type === 'Доход' ? '+' : tx.type === 'Расход' ? '-' : '';
    const cls = tx.type === 'Доход' ? 'text-emerald-400' : tx.type === 'Расход' ? 'text-rose-400' : 'text-sky-400';
    right.appendChild(el('span', `font-bold font-mono-num ${cls}`, `${sign}${fmt(tx.amount, tx.currency)}`));
    const delBtn = el('button', 'text-slate-500 hover:text-rose-400 px-1.5 py-1', '🗑');
    delBtn.addEventListener('click', async () => {
      haptic('medium');
      state = await rpc('delete_tx', { tx_id: tx.id });
      renderAll();
    });
    right.appendChild(delBtn);
    row.appendChild(left);
    row.appendChild(right);
    feed.appendChild(row);
  }
}

function renderCashflowAndLimits(pCur) {
  document.getElementById('budget-model-select').value = state.budgetModel || '70/20/10';
  document.getElementById('cf-surplus').textContent = `Профицит/мес: ${fmt(state.cashflowForecast?.netMonthlySurplus || 0, pCur)}`;

  const cfList = document.getElementById('cf-list');
  cfList.replaceChildren();
  const incomes = state.cashflow?.incomes || [];
  const expenses = state.cashflow?.expenses || [];
  for (const item of [...incomes.map((x) => ({ ...x, _k: 'in' })), ...expenses.map((x) => ({ ...x, _k: 'ex' }))]) {
    const row = el('div', 'p-2.5 rounded-xl bg-slate-900/70 flex justify-between items-center');
    row.appendChild(el('span', '', `${item._k === 'in' ? '💰' : item.flexible ? '🟡' : '🔒'} ${item.title} (${item.dayOfMonth}-е)`));
    row.appendChild(el('span', `font-mono-num font-bold ${item._k === 'in' ? 'text-emerald-400' : 'text-rose-300'}`, fmt(item.amount, item.currency || pCur)));
    cfList.appendChild(row);
  }

  const limList = document.getElementById('limits-list');
  limList.replaceChildren();
  for (const [cat, val] of Object.entries(state.limits || {})) {
    const row = el('div', 'flex justify-between py-1 border-b border-white/5');
    row.appendChild(el('span', 'text-slate-300', cat));
    row.appendChild(el('span', 'text-white', fmt(val, pCur)));
    limList.appendChild(row);
  }
}

function renderGoals() {
  const list = document.getElementById('goals-list');
  list.replaceChildren();
  if (!(state.goals || []).length) {
    list.appendChild(el('div', 'card p-4 text-xs text-slate-400', 'Целей пока нет'));
    return;
  }
  for (const g of state.goals) {
    const card = el('div', 'card p-4 space-y-2');
    const top = el('div', 'flex justify-between text-xs font-bold');
    top.appendChild(el('span', '', `🎯 ${g.name}`));
    top.appendChild(el('span', 'font-mono-num text-emerald-400', `${g.progressPct}%`));
    const barWrap = el('div', 'h-2 rounded-full bg-slate-800 overflow-hidden');
    const bar = el('div', 'h-full bg-emerald-500');
    bar.style.width = `${g.progressPct}%`;
    barWrap.appendChild(bar);
    const bot = el('div', 'flex justify-between items-center text-[11px] text-slate-400 font-mono-num');
    bot.appendChild(el('span', '', `${fmt(g.saved, g.currency)} / ${fmt(g.target, g.currency)}`));
    const depBtn = el('button', 'px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300', '+ Пополнить');
    depBtn.addEventListener('click', async () => {
      const amtStr = prompt(`Сколько отложить на «${g.name}» (${g.currency})?`);
      const amt = Number(amtStr || 0);
      if (amt > 0) {
        state = await rpc('deposit_goal', { goal_id: g.id, amount: amt, currency: g.currency });
        renderAll();
      }
    });
    bot.appendChild(depBtn);
    card.appendChild(top);
    card.appendChild(barWrap);
    card.appendChild(bot);
    list.appendChild(card);
  }
}

function renderDebts() {
  const list = document.getElementById('debts-list');
  list.replaceChildren();
  const active = (state.debts || []).filter((d) => d.status !== 'repaid' && d.remaining > 0);
  if (!active.length) {
    list.appendChild(el('div', 'card p-4 text-xs text-slate-400', 'Активных долгов нет'));
    return;
  }
  for (const d of active) {
    const card = el('div', 'card p-4 flex justify-between items-center gap-2');
    const left = el('div', '');
    left.appendChild(el('div', 'text-xs font-bold', `${d.type === 'borrow' ? '🔴 Я должен:' : '🟢 Мне должен:'} ${d.counterparty}`));
    left.appendChild(el('div', 'text-[11px] text-slate-400 font-mono-num', `Остаток: ${fmt(d.remaining, d.currency)}`));
    const btn = el('button', 'px-3 py-1.5 rounded-xl bg-emerald-500/20 text-emerald-300 text-xs font-bold', 'Погасить');
    btn.addEventListener('click', async () => {
      state = await rpc('repay_debt', { debt_id: d.id, amount: d.remaining, currency: d.currency });
      renderAll();
    });
    card.appendChild(left);
    card.appendChild(btn);
    list.appendChild(card);
  }
}

function renderCurrencyTab() {
  const grid = document.getElementById('rates-grid');
  grid.replaceChildren();
  for (const cur of ['RUB', 'VND', 'EUR', 'AMD', 'USDT']) {
    const box = el('div', 'p-2.5 rounded-xl bg-slate-900/70 border border-white/5');
    box.appendChild(el('div', 'text-[10px] text-slate-400', `1 USD → ${cur}`));
    box.appendChild(el('div', 'font-bold text-white', String(state.rates?.[cur] || '-')));
    grid.appendChild(box);
  }
}

// Event bindings
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    haptic('light');
    const target = btn.getAttribute('data-tab');
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    document.getElementById(`tab-${target}`).classList.remove('hidden');
  });
});

document.getElementById('primary-cur-select').addEventListener('change', async (e) => {
  state = await rpc('set_primary_currency', { currency: e.target.value });
  renderAll();
});

document.getElementById('donut-mode-exp').addEventListener('click', () => {
  donutMode = 'expense';
  renderDonut(state.primaryCurrency);
});
document.getElementById('donut-mode-inc').addEventListener('click', () => {
  donutMode = 'income';
  renderDonut(state.primaryCurrency);
});

document.getElementById('btn-submit-tx').addEventListener('click', async () => {
  const kind = document.getElementById('tx-kind').value;
  const amount = Number(document.getElementById('tx-amount').value || 0);
  const currency = document.getElementById('tx-currency').value;
  const category = document.getElementById('tx-category').value.trim() || 'Разное';
  const comment = document.getElementById('tx-comment').value.trim() || category;
  if (amount <= 0 && kind !== 'balance_set') return;
  haptic('medium');
  state = await rpc(kind === 'balance_set' ? 'set_balance' : 'add_tx', { tx_kind: kind, amount, currency, category, comment });
  document.getElementById('tx-amount').value = '';
  document.getElementById('tx-comment').value = '';
  renderAll();
});

document.getElementById('btn-undo-last').addEventListener('click', async () => {
  haptic('medium');
  state = await rpc('undo_tx');
  renderAll();
});

document.getElementById('btn-open-horizon').addEventListener('click', () => {
  document.getElementById('horizon-date-inp').value = state?.targetDate || '';
  document.getElementById('horizon-modal').classList.remove('hidden');
});
document.getElementById('btn-close-horizon').addEventListener('click', () => {
  document.getElementById('horizon-modal').classList.add('hidden');
});
document.getElementById('btn-save-horizon').addEventListener('click', async () => {
  const d = document.getElementById('horizon-date-inp').value;
  document.getElementById('horizon-modal').classList.add('hidden');
  if (d) {
    state = await rpc('set_horizon_date', { target_date: d });
    renderAll();
  }
});

document.getElementById('budget-model-select').addEventListener('change', async (e) => {
  state = await rpc('set_model', { model: e.target.value });
  renderAll();
});

document.getElementById('btn-add-cf').addEventListener('click', async () => {
  const kind = document.getElementById('cf-kind').value;
  const title = document.getElementById('cf-title').value.trim();
  const amount = Number(document.getElementById('cf-amount').value || 0);
  const dayOfMonth = Number(document.getElementById('cf-day').value || 1);
  if (!title || amount <= 0) return;
  const cf = structuredClone(state.cashflow || { incomes: [], expenses: [] });
  const entry = { id: `cf-${Date.now()}`, title, amount, currency: state.primaryCurrency, dayOfMonth, flexible: kind === 'expense_flex' };
  if (kind === 'income') cf.incomes.push(entry);
  else cf.expenses.push(entry);
  state = await rpc('save_cashflow', { cashflow: cf });
  document.getElementById('cf-title').value = '';
  document.getElementById('cf-amount').value = '';
  renderAll();
});

document.getElementById('btn-save-limit').addEventListener('click', async () => {
  const cat = document.getElementById('lim-cat').value.trim();
  const val = Number(document.getElementById('lim-val').value || 0);
  if (!cat || val < 0) return;
  const limits = { ...(state.limits || {}), [cat]: val };
  state = await rpc('save_limits', { limits });
  document.getElementById('lim-cat').value = '';
  document.getElementById('lim-val').value = '';
  renderAll();
});

document.getElementById('btn-add-goal').addEventListener('click', async () => {
  const name = document.getElementById('goal-name').value.trim();
  const target = Number(document.getElementById('goal-target').value || 0);
  const currency = document.getElementById('goal-cur').value;
  if (!name || target <= 0) return;
  state = await rpc('add_goal', { name, target, currency });
  document.getElementById('goal-name').value = '';
  document.getElementById('goal-target').value = '';
  renderAll();
});

document.getElementById('btn-add-debt').addEventListener('click', async () => {
  const debt_type = document.getElementById('debt-type').value;
  const counterparty = document.getElementById('debt-person').value.trim();
  const amount = Number(document.getElementById('debt-amount').value || 0);
  const currency = document.getElementById('debt-cur').value;
  if (!counterparty || amount <= 0) return;
  state = await rpc('add_debt', { debt_type, counterparty, amount, currency });
  document.getElementById('debt-person').value = '';
  document.getElementById('debt-amount').value = '';
  renderAll();
});

document.querySelectorAll('.conv-inp').forEach((inp) => {
  inp.addEventListener('input', () => {
    if (!state?.rates) return;
    const fromCur = inp.getAttribute('data-conv');
    const val = Number(inp.value || 0);
    const usd = val / (state.rates[fromCur] || 1);
    document.querySelectorAll('.conv-inp').forEach((other) => {
      const toCur = other.getAttribute('data-conv');
      if (toCur === fromCur) return;
      const out = usd * (state.rates[toCur] || 1);
      other.value = toCur === 'USD' || toCur === 'USDT' || toCur === 'EUR' ? out.toFixed(2) : String(Math.round(out));
    });
  });
});

async function initDashboard() {
  const btnConnect = document.getElementById('btn-connect-drive');
  const btnRetry = document.getElementById('btn-retry-init');
  const msgEl = document.getElementById('onboarding-msg');
  try {
    msgEl.textContent = 'Загрузка...';
    state = await rpc('get_dashboard');
    renderAll();
  } catch (err) {
    document.getElementById('app-view').classList.add('hidden');
    document.getElementById('onboarding-view').classList.remove('hidden');
    btnConnect.disabled = true;
    btnConnect.classList.add('hidden');
    btnRetry.classList.remove('hidden');
    msgEl.textContent = `Ошибка подключения (${err.message}). Откройте Mini App внутри Telegram.`;
  }
}

document.getElementById('btn-retry-init').addEventListener('click', () => {
  haptic('light');
  initDashboard();
});

initDashboard();
