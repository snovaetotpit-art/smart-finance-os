import assert from 'node:assert/strict';
import test from 'node:test';
import { TursoHttpClient } from '../src/services/store.js';

test('TursoHttpClient encodes Hrana args, decodes rows, and runs executeMultiple', async () => {
  const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    calls.push({ url: String(input), auth: headers.Authorization || null, body });

    const reqs = body.requests as Array<{ type: string; stmt?: { sql: string } }>;
    const results = reqs
      .filter((r) => r.type === 'execute')
      .map((r) => {
        if (r.stmt?.sql.includes('FAIL_SQL')) {
          return { type: 'error', error: { message: 'syntax error near FAIL_SQL' } };
        }
        return {
          type: 'ok',
          response: {
            result: {
              cols: [{ name: 'tg_id' }, { name: 'token_expires_at' }, { name: 'spreadsheet_id' }],
              rows: [[{ type: 'text', value: '289470090' }, { type: 'integer', value: '1766700000' }, { type: 'null' }]],
              affected_row_count: 1
            }
          }
        };
      });

    return new Response(JSON.stringify({ results }), { status: 200 });
  };

  const client = new TursoHttpClient('https://db.turso.io', 'jwt-tok', mockFetch);
  const res = await client.execute({
    sql: 'SELECT * FROM users WHERE tg_id = ? AND token_expires_at > ? AND deleted = ? AND ratio = ?',
    args: ['289470090', 100, null, 1.5]
  });

  assert.equal(calls[0].url, 'https://db.turso.io/v2/pipeline');
  assert.equal(calls[0].auth, 'Bearer jwt-tok');
  const sentArgs = (calls[0].body.requests as Array<{ stmt?: { args: unknown[] } }>)[0].stmt?.args;
  assert.deepEqual(sentArgs, [
    { type: 'text', value: '289470090' },
    { type: 'integer', value: '100' },
    { type: 'null' },
    { type: 'float', value: 1.5 }
  ]);
  assert.equal(res.rowsAffected, 1);
  assert.deepEqual(res.rows, [{ tg_id: '289470090', token_expires_at: 1766700000, spreadsheet_id: null }]);

  await client.executeMultiple('CREATE TABLE IF NOT EXISTS a(x INT); CREATE TABLE IF NOT EXISTS b(y TEXT);');
  const multiReqs = calls[1].body.requests as Array<{ type: string }>;
  assert.equal(multiReqs.length, 3); // 2 executes + 1 close

  await assert.rejects(() => client.execute('SELECT FAIL_SQL'), /syntax error near FAIL_SQL/);
});
