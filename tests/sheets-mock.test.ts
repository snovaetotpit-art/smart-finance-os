import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendTransaction,
  createUserSpreadsheet,
  deleteTransactionById,
  loadDashboardState,
  SHEET_HEADERS
} from '../src/services/google-sheets.js';

function createMockSheetsFetch() {
  const sheets: Record<string, unknown[][]> = {
    Transactions: [SHEET_HEADERS.Transactions],
    Settings: [SHEET_HEADERS.Settings],
    Goals: [SHEET_HEADERS.Goals],
    Debts_Loans: [SHEET_HEADERS.Debts_Loans]
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
      return new Response(JSON.stringify({ spreadsheetId: 'ss-mock-123' }), { status: 200 });
    }
    if (url.includes('/values:batchUpdate')) {
      const data = body.data as Array<{ range: string; values: unknown[][] }>;
      for (const item of data) {
        const name = item.range.split('!')[0];
        sheets[name] = item.values;
      }
      return new Response(JSON.stringify({ totalUpdatedRows: 1 }), { status: 200 });
    }
    if (url.includes('/values:batchGet')) {
      return new Response(
        JSON.stringify({
          valueRanges: [
            { values: sheets.Transactions },
            { values: sheets.Settings },
            { values: sheets.Goals },
            { values: sheets.Debts_Loans }
          ]
        }),
        { status: 200 }
      );
    }
    if (url.includes('/values/Settings!A1:C100') && method === 'GET') {
      return new Response(JSON.stringify({ values: sheets.Settings }), { status: 200 });
    }
    if (url.includes('/values/Settings!B') && method === 'PUT') {
      const rowNum = Number(url.match(/Settings!B(\d+)/)?.[1] || '1');
      const vals = body.values as unknown[][];
      sheets.Settings[rowNum - 1][1] = vals[0][0];
      return new Response(JSON.stringify({ updatedCells: 1 }), { status: 200 });
    }
    if (url.includes(':append')) {
      const sheetName = url.match(/\/values\/([^!]+)!/ )?.[1] || 'Transactions';
      const vals = body.values as unknown[][];
      sheets[sheetName].push(...vals);
      return new Response(JSON.stringify({ updates: { updatedRows: vals.length } }), { status: 200 });
    }
    if (url.includes('/values/Transactions!L') && method === 'PUT') {
      const rowNum = Number(url.match(/Transactions!L(\d+)/)?.[1] || '2');
      sheets.Transactions[rowNum - 1][11] = 'deleted';
      return new Response(JSON.stringify({ updatedCells: 1 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: `Unhandled mock: ${method} ${url}` } }), { status: 404 });
  };

  return { mockFetch, sheets };
}

test('Google Sheets engine creates 4 sheets, appends tx, and rolls back on undo/delete', async () => {
  const { mockFetch, sheets } = createMockSheetsFetch();
  const ssId = await createUserSpreadsheet('tok', 'My Finance', 'AMD', mockFetch);
  assert.equal(ssId, 'ss-mock-123');
  assert.equal(sheets.Transactions[0].length, 12);

  const tx1 = await appendTransaction(
    'tok',
    ssId,
    { kind: 'income', amount: 50000, currency: 'AMD', category: 'Зарплата', comment: 'Аванс' },
    mockFetch,
    true
  );
  assert.equal(tx1.newBalance, 50000);

  const tx2 = await appendTransaction(
    'tok',
    ssId,
    { kind: 'expense', amount: 2500, currency: 'AMD', category: 'Кофе', comment: 'Латте' },
    mockFetch,
    true
  );
  assert.equal(tx2.newBalance, 47500);

  const del = await deleteTransactionById('tok', ssId, tx2.txId, mockFetch, true);
  assert.equal(del.success, true);
  if (del.success) {
    assert.equal(del.balances.AMD, 50000);
  }

  const st = await loadDashboardState('tok', ssId, 'AMD', mockFetch, true);
  assert.equal(st.transactions.length, 1);
  assert.equal(st.balances.AMD, 50000);
});
