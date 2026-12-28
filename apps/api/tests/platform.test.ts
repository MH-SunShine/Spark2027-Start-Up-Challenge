import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { migrate } from '../src/db/migrate';
import { processOutbox, enqueueEmail, type Mailer } from '../src/modules/mail/outbox';
import { seedAdmin } from '../src/scripts/seed';
import { auth, PASSWORD, register, resetDb, setRole, setup, type TestEnv } from './helpers';

let t: TestEnv;
const api = (m: 'get' | 'post' | 'patch', path: string, token?: string) => {
  const r = request(t.app)[m](`/api/v1${path}`);
  return token ? r.set(auth(token)) : r;
};

beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.close());
beforeEach(() => resetDb(t.db));

describe('administration (RBAC)', () => {
  it('GET /admin/users : 401 sans jeton, 403 pour un participant, 200 pour un organisateur', async () => {
    const p = await register(t.app);
    const o = await register(t.app);
    await setRole(t.db, o.id, 'ORGANIZER');
    expect((await api('get', '/admin/users')).status).toBe(401);
    expect((await api('get', '/admin/users', p.token)).status).toBe(403);
    const res = await api('get', '/admin/users?pageSize=1', o.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.meta).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(JSON.stringify(res.body)).not.toMatch(/password|argon2/i);
  });

  it('pagination et filtres bornés ; recherche littérale (jokers LIKE et injection SQL neutralisés)', async () => {
    const o = await register(t.app);
    await setRole(t.db, o.id, 'ORGANIZER');
    await register(t.app);
    expect((await api('get', '/admin/users?pageSize=1000', o.token)).status).toBe(422);
    expect((await api('get', '/admin/users?page=0', o.token)).status).toBe(422);
    expect((await api('get', '/admin/users?role=ROOT', o.token)).status).toBe(422);
    expect((await api('get', `/admin/users?q=${encodeURIComponent('%')}`, o.token)).body.data).toHaveLength(0);
    const inj = await api('get', `/admin/users?q=${encodeURIComponent("x' OR '1'='1")}`, o.token);
    expect(inj.status).toBe(200);
    expect(inj.body.data).toHaveLength(0);
    expect((await t.db.query(`SELECT count(*)::int n FROM users`)).rows[0]!.n).toBe(2);
    expect((await api('get', `/admin/users?q=${o.username}`, o.token)).body.data).toHaveLength(1);
  });

  it('seul un ADMIN change un rôle (immédiat, audité) ; jamais le sien ; valeurs validées', async () => {
    const admin = await register(t.app);
    const org = await register(t.app);
    const user = await register(t.app);
    await setRole(t.db, admin.id, 'ADMIN');
    await setRole(t.db, org.id, 'ORGANIZER');

    expect((await api('patch', `/admin/users/${user.id}/role`, user.token).send({ role: 'ADMIN' })).status).toBe(403); // auto-promotion
    expect((await api('patch', `/admin/users/${user.id}/role`, org.token).send({ role: 'JURY' })).status).toBe(403); // organisateur ≠ admin
    expect((await api('patch', `/admin/users/${admin.id}/role`, admin.token).send({ role: 'PARTICIPANT' })).status).toBe(403);
    expect((await api('patch', `/admin/users/${user.id}/role`, admin.token).send({ role: 'ROOT' })).status).toBe(422);
    expect((await api('patch', '/admin/users/pas-un-uuid/role', admin.token).send({ role: 'JURY' })).status).toBe(422);
    expect((await api('patch', '/admin/users/00000000-0000-4000-8000-000000000000/role', admin.token).send({ role: 'JURY' })).status).toBe(404);

    expect((await api('patch', `/admin/users/${user.id}/role`, admin.token).send({ role: 'MENTOR' })).status).toBe(200);
    expect((await api('get', '/me', user.token)).body.data.role).toBe('MENTOR');
    const log = (await t.db.query(`SELECT actor_id, meta FROM audit_logs WHERE action = 'admin.set_role'`)).rows[0]!;
    expect(log.actor_id).toBe(admin.id);
    expect(log.meta).toEqual({ from: 'PARTICIPANT', to: 'MENTOR' });
  });

  it('désactiver un compte coupe immédiatement jeton d’accès et sessions', async () => {
    const admin = await register(t.app);
    await setRole(t.db, admin.id, 'ADMIN');
    const user = await register(t.app);
    expect((await api('patch', `/admin/users/${user.id}/status`, admin.token).send({ isActive: false })).status).toBe(200);
    expect((await api('get', '/me', user.token)).status).toBe(401);
    expect((await request(t.app).post('/api/v1/auth/refresh').set({ 'X-Requested-With': 'spark-web' }).set('Cookie', user.cookie)).status).toBe(401);
    expect((await api('patch', `/admin/users/${admin.id}/status`, admin.token).send({ isActive: false })).status).toBe(403);
  });
});

describe('contenu public et contact', () => {
  it('GET /event : événement, 3 jours, mis en cache 60 s, sans authentification', async () => {
    const res = await api('get', '/event');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body.data.days.map((d: { title: string }) => d.title)).toEqual(['SPARK', 'SPRINT', 'SHINE']);
    expect(res.body.data.event.name).toMatch(/SPARK/);
    expect(res.body.data.partners).toEqual([]);
  });

  it('GET /skills', async () => {
    const res = await api('get', '/skills');
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(30);
  });

  it('contact : enregistre ; urgent → alerte en file ; honeypot rempli → rien d’enregistré', async () => {
    const body = { name: 'Visiteur', email: 'visiteur@example.test', subject: 'Question', message: 'Bonjour, une question sur le règlement.' };
    expect((await api('post', '/contact').send(body)).status).toBe(202);
    expect((await t.db.query(`SELECT count(*)::int n FROM email_outbox`)).rows[0]!.n).toBe(0);
    expect((await api('post', '/contact').send({ ...body, isUrgent: true })).status).toBe(202);
    const alert = (await t.db.query(`SELECT to_email FROM email_outbox WHERE template = 'urgent-alert'`)).rows;
    expect(alert).toEqual([{ to_email: 'urgent@example.test' }]);
    const before = (await t.db.query(`SELECT count(*)::int n FROM contact_messages`)).rows[0]!.n;
    const bot = await api('post', '/contact').send({ ...body, website: 'http://spam.example' });
    expect(bot.status).toBe(202);
    expect((await t.db.query(`SELECT count(*)::int n FROM contact_messages`)).rows[0]!.n).toBe(before);
    const row = (await t.db.query(`SELECT ip_hash FROM contact_messages LIMIT 1`)).rows[0]!;
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/); // l'IP n'est jamais stockée en clair
  });

  it('contact : validation (email, taille, champs inconnus) et limitation par IP', async () => {
    const ok = { name: 'Visiteur', email: 'visiteur@example.test', subject: 'Question', message: 'Bonjour, une question sur le règlement.' };
    expect((await api('post', '/contact').send({ ...ok, email: 'x' })).status).toBe(422);
    expect((await api('post', '/contact').send({ ...ok, message: 'x'.repeat(5001) })).status).toBe(422);
    expect((await api('post', '/contact').send({ ...ok, status: 'DONE' })).status).toBe(422);
    const rl = await setup({ RATE_LIMIT_ENABLED: 'true', RL_CONTACT_PER_HOUR_IP: '2' });
    try {
      const send = () => request(rl.app).post('/api/v1/contact').send(ok);
      expect((await send()).status).toBe(202);
      expect((await send()).status).toBe(202);
      expect((await send()).status).toBe(429);
    } finally {
      await rl.close();
    }
  });
});

describe('sécurité HTTP transversale', () => {
  it('JSON invalide → 400 propre ; corps > 100 Ko → 413 ; route inconnue → 404 JSON ; jamais de stack', async () => {
    const bad = await request(t.app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email": ');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    const big = await request(t.app).post('/api/v1/auth/login').send({ email: 'a@b.co', password: 'x'.repeat(200_000) });
    expect(big.status).toBe(413);
    const nf = await api('get', '/nexiste-pas');
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('NOT_FOUND');
    for (const r of [bad, big, nf]) expect(JSON.stringify(r.body)).not.toMatch(/stack|node_modules|at \w+ \(/);
  });

  it('en-têtes de sécurité, pas de X-Powered-By, identifiant de requête assaini', async () => {
    const res = await request(t.app).get('/health').set('X-Request-Id', 'bad id with spaces!');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/); // remplacé par un UUID
    const ok = await request(t.app).get('/health').set('X-Request-Id', 'trace-1234abcd');
    expect(ok.headers['x-request-id']).toBe('trace-1234abcd');
  });

  it('CORS : origine autorisée avec cookies ; origine inconnue sans aucun en-tête d’autorisation', async () => {
    const good = await request(t.app).options('/api/v1/auth/login').set('Origin', 'http://localhost:3000').set('Access-Control-Request-Method', 'POST');
    expect(good.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(good.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(t.app).options('/api/v1/auth/login').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    const evilGet = await request(t.app).get('/api/v1/event').set('Origin', 'https://evil.example');
    expect(evilGet.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sondes : /health, /health/ready ; panne de base → 503 sans détail ; erreur interne → 500 sans fuite', async () => {
    expect((await request(t.app).get('/health')).body).toEqual({ status: 'ok' });
    expect((await request(t.app).get('/health/ready')).body).toEqual({ status: 'ready' });
    const broken = createApp({
      ...t.ctx,
      db: { ...t.db, query: async () => { throw new Error('SECRET postgres://user:pw@internal-host/db'); } } as typeof t.db,
    });
    const ready = await request(broken).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(JSON.stringify(ready.body)).not.toContain('SECRET');
    const fail = await request(broken).get('/api/v1/skills');
    expect(fail.status).toBe(500);
    expect(fail.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(fail.body)).not.toMatch(/SECRET|postgres:|internal-host/);
    expect(fail.body.error.requestId).toBeTruthy();
  });

  it('les routes authentifiées ne sont jamais mises en cache partagé', async () => {
    const s = await register(t.app);
    for (const p of ['/me', `/participants/${s.username}`]) expect((await api('get', p, s.token)).headers['cache-control']).toBe('no-store');
  });
});

describe('boîte d’envoi d’emails (outbox)', () => {
  const sent: string[] = [];
  const okMailer: Mailer = { send: async (m) => void sent.push(m.to) };
  const failMailer: Mailer = { send: async () => { throw new Error('SMTP down\r\nsecret'); } };

  it('envoie, efface le payload (jetons) et ne renvoie pas deux fois', async () => {
    sent.length = 0;
    await enqueueEmail(t.db, { to: 'a@example.test', template: 'verify-email', payload: { fullName: 'A', token: 'tok-secret-0123456789' } });
    expect(await processOutbox(t.ctx, okMailer)).toBe(1);
    expect(sent).toEqual(['a@example.test']);
    const row = (await t.db.query(`SELECT status, payload, sent_at FROM email_outbox`)).rows[0]!;
    expect(row.status).toBe('SENT');
    expect(row.payload).toEqual({});
    expect(await processOutbox(t.ctx, okMailer)).toBe(0);
  });

  it('échec : reprogrammé avec attente exponentielle, bail empêchant le double envoi, puis FAILED après 5 essais', async () => {
    await enqueueEmail(t.db, { to: 'b@example.test', template: 'verify-email', payload: { fullName: 'B', token: 't' } });
    expect(await processOutbox(t.ctx, failMailer)).toBe(1);
    let row = (await t.db.query(`SELECT status, attempts, error, next_attempt_at > now() AS later FROM email_outbox`)).rows[0]!;
    expect(row).toMatchObject({ status: 'QUEUED', attempts: 1, later: true });
    expect(row.error).not.toMatch(/[\r\n]/);
    expect(await processOutbox(t.ctx, okMailer)).toBe(0); // pas encore dû : aucun doublon
    for (let i = 0; i < 4; i++) {
      await t.db.query(`UPDATE email_outbox SET next_attempt_at = now()`);
      await processOutbox(t.ctx, failMailer);
    }
    row = (await t.db.query(`SELECT status, attempts, payload FROM email_outbox`)).rows[0]!;
    expect(row).toMatchObject({ status: 'FAILED', attempts: 5, payload: {} });
  });

  it('deux workers en parallèle ne traitent jamais le même message deux fois', async () => {
    sent.length = 0;
    for (let i = 0; i < 20; i++) await enqueueEmail(t.db, { to: `w${i}@example.test`, template: 'verify-email', payload: { fullName: 'W', token: 't' } });
    await Promise.all([processOutbox(t.ctx, okMailer, 20), processOutbox(t.ctx, okMailer, 20), processOutbox(t.ctx, okMailer, 20)]);
    expect(sent).toHaveLength(20);
    expect(new Set(sent).size).toBe(20);
  });
});

describe('migrations et seed', () => {
  it('sont idempotentes ; une migration modifiée après coup est refusée', async () => {
    expect(await migrate(t.db)).toEqual([]);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    const src = path.resolve(__dirname, '../migrations/001_identity_teams.sql');
    writeFileSync(path.join(dir, '001_identity_teams.sql'), readFileSync(src, 'utf8') + '\n-- altéré');
    await expect(migrate(t.db, dir)).rejects.toThrow(/modifiée après application/);
  });

  it('seedAdmin : crée un admin vérifié, n’écrase jamais un compte existant, refuse un mot de passe faible', async () => {
    expect(await seedAdmin(t.db, 'Chef@Example.test', 'Phrase-Admin-Solide-27!')).toBe('created');
    expect(await seedAdmin(t.db, 'chef@example.test', 'Autre-Phrase-Solide-27!')).toBe('exists');
    const row = (await t.db.query(`SELECT role, email_verified_at FROM users WHERE email = 'chef@example.test'`)).rows[0]!;
    expect(row.role).toBe('ADMIN');
    expect(row.email_verified_at).not.toBeNull();
    await expect(seedAdmin(t.db, 'x@example.test', 'password123')).rejects.toThrow(/refusé/);
    const login = await request(t.app).post('/api/v1/auth/login').send({ email: 'chef@example.test', password: 'Phrase-Admin-Solide-27!' });
    expect(login.status).toBe(200);
    expect(login.body.data.user.role).toBe('ADMIN');
  });
});

void PASSWORD;
