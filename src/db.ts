import { readFileSync } from 'node:fs';
import pg from 'pg';

// bigint -> number: Telegram ID гарантированно меньше 2^52
const int8 = (v: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('bigint вне безопасного диапазона: ' + v);
  return n;
};
pg.types.setTypeParser(20, int8);
pg.types.setTypeParser(1016 as any, (v) => (v === '{}' ? [] : v.slice(1, -1).split(',').map(int8))); // bigint[]

export interface Q {
  query<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export interface DbOptions { url: string; ssl: 'off' | 'require' | 'verify'; ca?: string | undefined; max?: number }

export class Db implements Q {
  readonly pool: pg.Pool;
  constructor(o: DbOptions) {
    const url = new URL(o.url);
    url.searchParams.delete('sslmode'); // режим TLS задаётся только DATABASE_SSL
    this.pool = new pg.Pool({
      connectionString: url.toString(),
      max: o.max ?? 20,
      connectionTimeoutMillis: 15_000,
      idleTimeoutMillis: 30_000,
      ssl: o.ssl === 'off' ? false
        : o.ssl === 'verify' ? { rejectUnauthorized: true, ...(o.ca ? { ca: readFileSync(o.ca, 'utf8') } : {}) }
        : { rejectUnauthorized: false },
    });
    this.pool.on('error', () => { /* обрыв простаивающего соединения: пул откроет новое */ });
  }
  query<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]) {
    return this.pool.query<R>(text, values);
  }
  async rows<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<R[]> {
    return (await this.pool.query<R>(text, values)).rows;
  }
  async one<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<R | undefined> {
    return (await this.pool.query<R>(text, values)).rows[0];
  }
  async tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await c.query('begin');
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch((re) => { broken = re; });
      throw e;
    } finally {
      c.release(broken);
    }
  }
  close() { return this.pool.end(); }
}
