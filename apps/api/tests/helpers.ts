import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config/env';
import { createLogger } from '../src/config/logger';
import type { AppContext } from '../src/context';
import { createDb, type Db } from '../src/db/pool';
import { seedReferenceData } from '../src/scripts/seed';

export const PASSWORD = 'Str0ng-Passphrase!';

export function testConfig(over: Record<string, string> = {}) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL manquant');
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: url,
    PUBLIC_URL: 'http://localhost:3000',
    CORS_ORIGINS: 'http://localhost:3000',
    JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-0123456789',
    IP_HASH_SALT: 'test-salt-0123456789',
    RATE_LIMIT_ENABLED: 'false',
    COOKIE_SECURE: 'false',
    LOG_LEVEL: 'silent',
    URGENT_EMAIL: 'urgent@example.test',
    ...over,
  } as NodeJS.ProcessEnv);
}

export interface TestEnv {
  ctx: AppContext;
  app: Express;
  db: Db;
  close(): Promise<void>;
}

export async function setup(over: Record<string, string> = {}): Promise<TestEnv> {
  const config = testConfig(over);
  const db = createDb(config);
  const ctx: AppContext = { config, db, logger: createLogger(config) };
  await resetDb(db);
  return { ctx, app: createApp(ctx), db, close: () => db.close() };
}

export async function resetDb(db: Db): Promise<void> {
  await db.query(`TRUNCATE users, teams, ideas, email_outbox, audit_logs, contact_messages, game_scores, short_links,
                           organizations, faqs, social_links, sessions, event_days, event_settings, skills RESTART IDENTITY CASCADE`);
  await seedReferenceData(db);
}

let counter = 0;
const next = () => ++counter;

type Mode = 'NO_IDEA' | 'HAS_TEAM' | 'HAS_IDEA';

/** Charge utile d'inscription valide ; `over` écrase n'importe quel champ de premier niveau. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function payload(mode: Mode = 'NO_IDEA', over: Record<string, unknown> = {}): Record<string, any> {
  const n = next();
  const base: Record<string, unknown> = {
    fullName: `Test User ${n}`,
    username: `user_${n}`,
    email: `user${n}@example.test`,
    phone: `+21355${String(n).padStart(7, '0')}`,
    password: PASSWORD,
    acceptRules: true,
    mode,
  };
  if (mode === 'NO_IDEA') Object.assign(base, { skills: [{ skillId: 1, level: 4 }, { skillId: 2, level: 3 }], interests: ['smart-city'] });
  if (mode === 'HAS_TEAM') Object.assign(base, { team: { name: `Team Rocket ${n}`, size: 3, memberEmails: [`mate${n}@example.test`] } });
  if (mode === 'HAS_IDEA') {
    Object.assign(base, {
      idea: { title: `Idea number ${n}`, summary: 'Une idée de startup suffisamment détaillée.', theme: 'smart-city', lookingFor: 2, neededSkills: [{ skillId: 2, importance: 5 }] },
    });
  }
  return { ...base, ...over };
}

export interface Session {
  id: string;
  username: string;
  email: string;
  token: string;
  cookie: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: Record<string, any>;
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
export const CSRF = { 'X-Requested-With': 'spark-web' };

export function refreshCookie(res: request.Response): string {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('spark_rt='));
  if (!raw) throw new Error('cookie de rafraîchissement absent');
  return raw.split(';')[0]!;
}

export async function register(app: Express, mode: Mode = 'NO_IDEA', over: Record<string, unknown> = {}): Promise<Session> {
  const p = payload(mode, over);
  const res = await request(app).post('/api/v1/auth/register').send(p);
  if (res.status !== 201) throw new Error(`register a échoué : ${res.status} ${JSON.stringify(res.body)}`);
  return {
    id: res.body.data.user.id,
    username: res.body.data.user.username,
    email: res.body.data.user.email,
    token: res.body.data.accessToken,
    cookie: refreshCookie(res),
    body: res.body.data,
  };
}

/** Dernier jeton envoyé par email (lu dans l'outbox) pour un template et un destinataire. */
export async function lastToken(db: Db, template: string, to: string): Promise<string> {
  const { rows } = await db.query<{ payload: { token?: string } }>(
    `SELECT payload FROM email_outbox WHERE template = $1 AND to_email = $2 AND status = 'QUEUED' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [template, to],
  );
  const token = rows[0]?.payload.token;
  if (!token) throw new Error(`aucun email ${template} pour ${to}`);
  return token;
}

export const markVerified = (db: Db, userId: string) => db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [userId]);
export const setRole = (db: Db, userId: string, role: string) => db.query(`UPDATE users SET role = $2 WHERE id = $1`, [userId, role]);
