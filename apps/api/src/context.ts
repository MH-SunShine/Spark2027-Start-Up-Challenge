import type { Logger } from 'pino';
import type { Config } from './config/env';
import type { Db } from './db/pool';

export type Role = 'PARTICIPANT' | 'MENTOR' | 'JURY' | 'VOLUNTEER' | 'SPONSOR' | 'ORGANIZER' | 'ADMIN';
export const STAFF_ROLES: Role[] = ['ORGANIZER', 'ADMIN'];

export interface AuthUser {
  id: string;
  role: Role;
  username: string;
  email: string;
  fullName: string;
  emailVerified: boolean;
}

/** Dépendances injectées partout (facilite les tests : config et base sont substituables). */
export interface AppContext {
  config: Config;
  db: Db;
  logger: Logger;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}
