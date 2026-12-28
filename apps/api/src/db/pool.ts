import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import type { Config } from '../config/env';

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

export interface Db extends Queryable {
  pool: Pool;
  /** Exécute `fn` dans une transaction (COMMIT si succès, ROLLBACK si exception). */
  tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createDb(config: Pick<Config, 'DATABASE_URL' | 'DB_POOL_MAX'>): Db {
  const pool = new Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
    query_timeout: 12_000,
  });
  // Une connexion inactive qui échoue ne doit pas faire tomber le process.
  pool.on('error', () => undefined);

  return {
    pool,
    query: (text, values) => pool.query(text, values),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* la connexion est peut-être déjà perdue */
        }
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
