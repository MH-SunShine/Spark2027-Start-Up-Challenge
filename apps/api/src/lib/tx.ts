import type { PoolClient } from 'pg';
import type { AppContext } from '../context';

/** Raccourci lisible pour les routes : `withTx(ctx, (c) => ...)`. */
export const withTx = <T>(ctx: AppContext, fn: (c: PoolClient) => Promise<T>): Promise<T> => ctx.db.tx(fn);
