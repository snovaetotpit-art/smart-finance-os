import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';

/**
 * Zero-Financial-Data UserStore:
 * Stores ONLY user bindings (tg_id, spreadsheet_id, encrypted Google OAuth tokens,
 * primary_currency, tariff) + ephemeral oauth_states & dedup_keys.
 * Never stores transactions, balances, debts, accounts, or goals.
 */
export interface UserRecord {
  tg_id: string;
  username: string;
  first_name: string;
  spreadsheet_id: string | null;
  enc_refresh_token: string | null;
  enc_access_token: string | null;
  token_expires_at: number;
  primary_currency: string;
  tariff: string;
  created_at: string;
  updated_at: string;
}

export interface DbQueryResult {
  rows: Array<Record<string, unknown>>;
  rowsAffected: number;
}

export interface DbClientLike {
  execute(input: string | { sql: string; args?: unknown[] }): Promise<DbQueryResult>;
  executeMultiple?(sql: string): Promise<void>;
  close(): void;
}

interface HranaValue {
  type: 'null' | 'integer' | 'float' | 'text' | 'blob';
  value?: string | number;
}

function encodeHranaArg(v: unknown): HranaValue {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return { type: 'integer', value: String(v) };
    return { type: 'float', value: v };
  }
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  return { type: 'text', value: String(v) };
}

function decodeHranaVal(cell: HranaValue | undefined): unknown {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  if (cell.type === 'text') return String(cell.value ?? '');
  return cell.value ?? null;
}

export class TursoHttpClient implements DbClientLike {
  private endpoint: string;
  private authToken?: string;
  private fetchImpl: typeof fetch;

  constructor(baseUrl: string, authToken?: string, fetchImpl: typeof fetch = fetch) {
    this.endpoint = `${baseUrl.replace(/\/+$/, '')}/v2/pipeline`;
    this.authToken = authToken || undefined;
    this.fetchImpl = fetchImpl;
  }

  private async postPipeline(requests: Array<Record<string, unknown>>) {
    const res = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {})
      },
      body: JSON.stringify({ requests: [...requests, { type: 'close' }] })
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Turso HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      results?: Array<{
        type: 'ok' | 'error';
        error?: { message?: string };
        response?: {
          result?: {
            cols?: Array<{ name: string }>;
            rows?: HranaValue[][];
            affected_row_count?: number;
          };
        };
      }>;
    };
    return json.results || [];
  }

  async execute(input: string | { sql: string; args?: unknown[] }): Promise<DbQueryResult> {
    const sql = typeof input === 'string' ? input : input.sql;
    const args = typeof input === 'string' ? [] : input.args || [];
    const results = await this.postPipeline([
      {
        type: 'execute',
        stmt: { sql, args: args.map(encodeHranaArg) }
      }
    ]);
    const first = results[0];
    if (!first) return { rows: [], rowsAffected: 0 };
    if (first.type === 'error') {
      throw new Error(first.error?.message || 'Turso execute error');
    }
    const resObj = first.response?.result;
    const cols = resObj?.cols || [];
    const rawRows = resObj?.rows || [];
    const rows = rawRows.map((r) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        obj[cols[i].name] = decodeHranaVal(r[i]);
      }
      return obj;
    });
    return {
      rows,
      rowsAffected: Number(resObj?.affected_row_count || 0)
    };
  }

  async executeMultiple(sql: string): Promise<void> {
    const stmts = sql
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!stmts.length) return;
    const results = await this.postPipeline(
      stmts.map((s) => ({ type: 'execute', stmt: { sql: s, args: [] } }))
    );
    for (const r of results) {
      if (r.type === 'error') {
        throw new Error(r.error?.message || 'Turso executeMultiple error');
      }
    }
  }

  close(): void {
    // Stateless HTTP client
  }
}

export class UserStore {
  private client: DbClientLike;
  private initialized = false;
  private dbMode: 'turso' | 'sqlite';

  constructor(url: string, authToken?: string, fetchImpl: typeof fetch = fetch) {
    this.dbMode = url.startsWith('file:') ? 'sqlite' : 'turso';
    if (url.startsWith('file:')) {
      const filePath = url.slice('file:'.length);
      const dir = path.dirname(filePath);
      if (dir && dir !== '.') {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          // Ignore mkdir error on read-only FS; libSQL open will report if unwritable
        }
      }
      this.client = createClient({ url }) as unknown as DbClientLike;
    } else {
      const httpUrl = url.startsWith('libsql://') ? url.replace(/^libsql:\/\//, 'https://') : url;
      this.client = new TursoHttpClient(httpUrl, authToken, fetchImpl);
    }
  }

  async healthCheck(): Promise<{ ok: boolean; mode: 'turso' | 'sqlite'; error?: string }> {
    try {
      await this.init();
      await this.client.execute('SELECT 1');
      return { ok: true, mode: this.dbMode };
    } catch (e) {
      return { ok: false, mode: this.dbMode, error: (e as Error).message };
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS users (
        tg_id TEXT PRIMARY KEY,
        username TEXT NOT NULL DEFAULT '',
        first_name TEXT NOT NULL DEFAULT '',
        spreadsheet_id TEXT,
        enc_refresh_token TEXT,
        enc_access_token TEXT,
        token_expires_at INTEGER NOT NULL DEFAULT 0,
        primary_currency TEXT NOT NULL DEFAULT 'VND',
        tariff TEXT NOT NULL DEFAULT 'free',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS oauth_states (
        state TEXT PRIMARY KEY,
        tg_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS dedup_keys (
        key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `);
    this.initialized = true;
  }

  private mapUser(row: Record<string, unknown>): UserRecord {
    return {
      tg_id: String(row.tg_id),
      username: String(row.username || ''),
      first_name: String(row.first_name || ''),
      spreadsheet_id: row.spreadsheet_id ? String(row.spreadsheet_id) : null,
      enc_refresh_token: row.enc_refresh_token ? String(row.enc_refresh_token) : null,
      enc_access_token: row.enc_access_token ? String(row.enc_access_token) : null,
      token_expires_at: Number(row.token_expires_at || 0),
      primary_currency: String(row.primary_currency || 'VND'),
      tariff: String(row.tariff || 'free'),
      created_at: String(row.created_at || ''),
      updated_at: String(row.updated_at || '')
    };
  }

  async getUser(tgId: string): Promise<UserRecord | null> {
    await this.init();
    const res = await this.client.execute({
      sql: 'SELECT * FROM users WHERE tg_id = ?',
      args: [String(tgId)]
    });
    if (!res.rows.length) return null;
    return this.mapUser(res.rows[0] as unknown as Record<string, unknown>);
  }

  async upsertUser(tgId: string, username = '', firstName = '', adminId = ''): Promise<UserRecord> {
    await this.init();
    const now = new Date().toISOString();
    const tariff = adminId && String(tgId) === String(adminId) ? 'admin' : 'free';
    await this.client.execute({
      sql: `
        INSERT INTO users (tg_id, username, first_name, tariff, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tg_id) DO UPDATE SET
          username = CASE WHEN excluded.username != '' THEN excluded.username ELSE users.username END,
          first_name = CASE WHEN excluded.first_name != '' THEN excluded.first_name ELSE users.first_name END,
          updated_at = excluded.updated_at
      `,
      args: [String(tgId), username, firstName, tariff, now, now]
    });
    const user = await this.getUser(tgId);
    if (!user) throw new Error('Failed to upsert user');
    return user;
  }

  async setUserTokens(
    tgId: string,
    encRefreshToken: string | null,
    encAccessToken: string,
    tokenExpiresAt: number
  ): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    await this.client.execute({
      sql: `
        UPDATE users SET
          enc_refresh_token = COALESCE(?, enc_refresh_token),
          enc_access_token = ?,
          token_expires_at = ?,
          updated_at = ?
        WHERE tg_id = ?
      `,
      args: [encRefreshToken, encAccessToken, tokenExpiresAt, now, String(tgId)]
    });
  }

  async clearUserTokens(tgId: string): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    await this.client.execute({
      sql: `
        UPDATE users SET
          enc_refresh_token = NULL,
          enc_access_token = NULL,
          token_expires_at = 0,
          updated_at = ?
        WHERE tg_id = ?
      `,
      args: [now, String(tgId)]
    });
  }

  async setUserSpreadsheet(tgId: string, spreadsheetId: string): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    await this.client.execute({
      sql: 'UPDATE users SET spreadsheet_id = ?, updated_at = ? WHERE tg_id = ?',
      args: [spreadsheetId, now, String(tgId)]
    });
  }

  async setUserCurrency(tgId: string, currency: string): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    await this.client.execute({
      sql: 'UPDATE users SET primary_currency = ?, updated_at = ? WHERE tg_id = ?',
      args: [currency.toUpperCase(), now, String(tgId)]
    });
  }

  async setUserTariff(tgId: string, tariff: string): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    await this.client.execute({
      sql: 'UPDATE users SET tariff = ?, updated_at = ? WHERE tg_id = ?',
      args: [tariff, now, String(tgId)]
    });
  }

  async listUsers(): Promise<UserRecord[]> {
    await this.init();
    const res = await this.client.execute('SELECT * FROM users ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapUser(r as unknown as Record<string, unknown>));
  }

  async findUserByQuery(query: string): Promise<UserRecord | null> {
    await this.init();
    const clean = query.trim().replace(/^@/, '');
    if (!clean) return null;
    const byId = await this.getUser(clean);
    if (byId) return byId;
    const res = await this.client.execute({
      sql: 'SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
      args: [clean]
    });
    if (!res.rows.length) return null;
    return this.mapUser(res.rows[0] as unknown as Record<string, unknown>);
  }

  async saveOAuthState(state: string, tgId: string, ttlSec = 600): Promise<void> {
    await this.init();
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSec;
    await this.client.execute({
      sql: 'INSERT OR REPLACE INTO oauth_states (state, tg_id, expires_at) VALUES (?, ?, ?)',
      args: [state, String(tgId), expiresAt]
    });
  }

  async popOAuthState(state: string): Promise<string | null> {
    await this.init();
    const now = Math.floor(Date.now() / 1000);
    const res = await this.client.execute({
      sql: 'SELECT tg_id, expires_at FROM oauth_states WHERE state = ?',
      args: [state]
    });
    await this.client.execute({ sql: 'DELETE FROM oauth_states WHERE state = ?', args: [state] });
    if (!res.rows.length) return null;
    const row = res.rows[0] as unknown as { tg_id: string; expires_at: number };
    if (Number(row.expires_at) < now) return null;
    return String(row.tg_id);
  }

  /**
   * Returns true if the key was newly claimed (not a duplicate); false if already exists and unexpired.
   */
  async claimDedupKey(key: string, ttlSec: number): Promise<boolean> {
    await this.init();
    const now = Math.floor(Date.now() / 1000);
    await this.client.execute({
      sql: 'DELETE FROM dedup_keys WHERE expires_at <= ?',
      args: [now]
    });
    const res = await this.client.execute({
      sql: 'INSERT OR IGNORE INTO dedup_keys (key, expires_at) VALUES (?, ?)',
      args: [key, now + ttlSec]
    });
    return (res.rowsAffected || 0) > 0;
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
