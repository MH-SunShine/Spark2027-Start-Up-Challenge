import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, CSRF, lastToken, markVerified, PASSWORD, payload, refreshCookie, register, resetDb, setRole, setup, type TestEnv } from './helpers';

let t: TestEnv;
const post = (path: string) => request(t.app).post(`/api/v1${path}`);

beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.close());
beforeEach(() => resetDb(t.db));

const count = async (sql: string, v: unknown[] = []) => (await t.db.query<{ n: number }>(sql, v)).rows[0]!.n;

describe('POST /auth/register', () => {
  it('parcours NO_IDEA : crée le compte, ouvre une session, met l’email de vérification en file', async () => {
    const p = payload('NO_IDEA');
    const res = await post('/auth/register').send(p);
    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ username: p.username, role: 'PARTICIPANT', registrationMode: 'NO_IDEA', emailVerified: false });
    expect(res.body.data.accessToken).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash/i);
    expect(res.headers['cache-control']).toBe('no-store');

    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('spark_rt='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

    const row = (await t.db.query(`SELECT password_hash FROM users WHERE username = $1`, [p.username])).rows[0]!;
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(await count(`SELECT count(*)::int n FROM user_skills`)).toBe(2);
    expect(await count(`SELECT count(*)::int n FROM email_outbox WHERE template = 'verify-email' AND to_email = $1`, [p.email])).toBe(1);
    // le refresh token n'est jamais stocké en clair
    const raw = refreshCookie(res).split('=')[1]!;
    expect(await count(`SELECT count(*)::int n FROM refresh_tokens WHERE token_hash = $1`, [raw])).toBe(0);
  });

  it('parcours HAS_TEAM : équipe créée, chef inscrit, invitations en attente NON envoyées', async () => {
    const p = payload('HAS_TEAM');
    const res = await post('/auth/register').send(p);
    expect(res.status).toBe(201);
    const team = (await t.db.query(`SELECT t.id, t.max_size, tm.role FROM teams t JOIN team_members tm ON tm.team_id = t.id WHERE t.leader_id = $1`, [res.body.data.user.id])).rows[0]!;
    expect(team).toMatchObject({ max_size: 3, role: 'LEADER' });
    const inv = (await t.db.query(`SELECT invited_email, token_hash, status FROM team_invitations WHERE team_id = $1`, [team.id])).rows;
    expect(inv).toEqual([{ invited_email: p.team.memberEmails[0], token_hash: null, status: 'PENDING' }]);
    expect(await count(`SELECT count(*)::int n FROM email_outbox WHERE template = 'team-invitation'`)).toBe(0);
  });

  it('parcours HAS_IDEA : idée publiée avec compétences recherchées', async () => {
    const res = await post('/auth/register').send(payload('HAS_IDEA'));
    expect(res.status).toBe(201);
    expect(await count(`SELECT count(*)::int n FROM ideas WHERE author_id = $1 AND status = 'PUBLISHED' AND team_id IS NULL`, [res.body.data.user.id])).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM idea_skills`)).toBe(1);
  });

  it('refuse un email ou un username déjà pris (insensible à la casse) avec 409', async () => {
    const first = payload('NO_IDEA');
    expect((await post('/auth/register').send(first)).status).toBe(201);
    const dupEmail = await post('/auth/register').send(payload('NO_IDEA', { email: first.email.toUpperCase() }));
    expect(dupEmail.status).toBe(409);
    expect(dupEmail.body.error.code).toBe('EMAIL_TAKEN');
    const dupUser = await post('/auth/register').send(payload('NO_IDEA', { username: first.username.toUpperCase() }));
    expect(dupUser.status).toBe(409);
    expect(dupUser.body.error.code).toBe('USERNAME_TAKEN');
  });

  it('inscriptions simultanées avec le même email : une seule réussit', async () => {
    const email = 'race@example.test';
    const results = await Promise.all(Array.from({ length: 5 }, () => post('/auth/register').send(payload('NO_IDEA', { email }))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await count(`SELECT count(*)::int n FROM users WHERE email = $1`, [email])).toBe(1);
  });

  it('rejette le mass assignment (role, isActive) et ne crée rien', async () => {
    for (const extra of [{ role: 'ADMIN' }, { isActive: true }, { emailVerifiedAt: '2020-01-01' }]) {
      const res = await post('/auth/register').send(payload('NO_IDEA', extra));
      expect(res.status).toBe(422);
    }
    expect(await count(`SELECT count(*)::int n FROM users`)).toBe(0);
  });

  it.each([
    ['mot de passe faible', { password: 'password123' }, 'password'],
    ['mot de passe contenant le username', { username: 'jeanmarc', password: 'xx-jeanmarc-xx-9' }, 'password'],
    ['téléphone invalide', { phone: '0550123456' }, 'phone'],
    ['username réservé', { username: 'admin' }, 'username'],
    ['règlement non accepté', { acceptRules: false }, 'acceptRules'],
    ['email invalide', { email: 'pas-un-email' }, 'email'],
  ])('422 : %s', async (_n, over, field) => {
    const res = await post('/auth/register').send(payload('NO_IDEA', over));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toContain(field);
  });

  it('compétence inconnue : 422 et transaction annulée (aucun utilisateur créé)', async () => {
    const res = await post('/auth/register').send(payload('NO_IDEA', { skills: [{ skillId: 1 }, { skillId: 99999 }] }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UNKNOWN_SKILL');
    expect(await count(`SELECT count(*)::int n FROM users`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM email_outbox`)).toBe(0);
  });

  it('équipe : trop d’invités pour la taille, ou nom d’équipe déjà pris', async () => {
    const tooMany = await post('/auth/register').send(payload('HAS_TEAM', { team: { name: 'Les Fusées', size: 2, memberEmails: ['a@x.io', 'b@x.io'] } }));
    expect(tooMany.status).toBe(422);
    await post('/auth/register').send(payload('HAS_TEAM', { team: { name: 'Les Fusées', size: 2, memberEmails: [] } }));
    const dup = await post('/auth/register').send(payload('HAS_TEAM', { team: { name: 'les fusées', size: 2, memberEmails: [] } }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('TEAM_NAME_TAKEN');
    expect(await count(`SELECT count(*)::int n FROM users`)).toBe(1); // le second compte a été annulé avec l'équipe
  });
});

describe('POST /auth/login', () => {
  it('connecte (email insensible à la casse) et le jeton donne accès à /me', async () => {
    const s = await register(t.app);
    const res = await post('/auth/login').send({ email: s.email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(200);
    const me = await request(t.app).get('/api/v1/me').set(auth(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.username).toBe(s.username);
    expect((await t.db.query(`SELECT last_login_at FROM users WHERE id = $1`, [s.id])).rows[0]!.last_login_at).not.toBeNull();
  });

  it('même réponse pour mot de passe faux et compte inexistant (pas d’énumération)', async () => {
    const s = await register(t.app);
    const wrong = await post('/auth/login').send({ email: s.email, password: 'mauvais-mot-de-passe' });
    const unknown = await post('/auth/login').send({ email: 'inconnu@example.test', password: 'mauvais-mot-de-passe' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect({ ...unknown.body.error, requestId: 0 }).toEqual({ ...wrong.body.error, requestId: 0 });
  });

  it('refuse un compte désactivé avec le même message', async () => {
    const s = await register(t.app);
    await t.db.query(`UPDATE users SET is_active = false WHERE id = $1`, [s.id]);
    const res = await post('/auth/login').send({ email: s.email, password: PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('valide le corps : email malformé, champ en trop, mot de passe énorme', async () => {
    expect((await post('/auth/login').send({ email: "' OR 1=1 --", password: 'x' })).status).toBe(422);
    expect((await post('/auth/login').send({ email: 'a@b.co', password: 'x', admin: true })).status).toBe(422);
    expect((await post('/auth/login').send({ email: 'a@b.co', password: 'x'.repeat(5000) })).status).toBe(422);
    expect((await post('/auth/login').send({ email: { $ne: null }, password: 'x' })).status).toBe(422);
  });
});

describe('jeton d’accès', () => {
  it('rejette : absent, mal formé, autre secret, alg=none, expiré, mauvais type, mauvaise audience', async () => {
    const s = await register(t.app);
    const get = (h: Record<string, string>) => request(t.app).get('/api/v1/me').set(h);
    const claims = { sub: s.id, typ: 'access' };
    const opts = { issuer: 'spark-api', audience: 'spark-web' };
    const secret = 'test-secret-test-secret-test-secret-0123456789';

    expect((await get({})).status).toBe(401);
    expect((await get({ Authorization: 'Bearer abc' })).status).toBe(401);
    expect((await get({ Authorization: `Basic ${s.token}` })).status).toBe(401);
    expect((await get(auth(jwt.sign(claims, 'un-autre-secret-un-autre-secret-0123456789', { ...opts, expiresIn: 60 })))).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ...claims, iss: 'spark-api', aud: 'spark-web', exp: 4102444800 })).toString('base64url')}.`;
    expect((await get(auth(none))).status).toBe(401);
    expect((await get(auth(jwt.sign(claims, secret, { ...opts, expiresIn: -10 })))).status).toBe(401);
    expect((await get(auth(jwt.sign({ sub: s.id, typ: 'refresh' }, secret, { ...opts, expiresIn: 60 })))).status).toBe(401);
    expect((await get(auth(jwt.sign(claims, secret, { issuer: 'spark-api', audience: 'autre', expiresIn: 60 })))).status).toBe(401);
    expect((await get(auth(jwt.sign(claims, secret, { ...opts, expiresIn: 60 })))).status).toBe(200); // témoin : le même jeton, valide
  });

  it('un compte désactivé ou supprimé perd l’accès immédiatement, un changement de rôle est immédiat', async () => {
    const s = await register(t.app);
    await t.db.query(`UPDATE users SET is_active = false WHERE id = $1`, [s.id]);
    expect((await request(t.app).get('/api/v1/me').set(auth(s.token))).status).toBe(401);
    await t.db.query(`UPDATE users SET is_active = true WHERE id = $1`, [s.id]);
    expect((await request(t.app).get('/api/v1/admin/users').set(auth(s.token))).status).toBe(403);
    await setRole(t.db, s.id, 'ORGANIZER'); // même jeton, rôle relu en base
    expect((await request(t.app).get('/api/v1/admin/users').set(auth(s.token))).status).toBe(200);
    await t.db.query(`DELETE FROM users WHERE id = $1`, [s.id]);
    expect((await request(t.app).get('/api/v1/me').set(auth(s.token))).status).toBe(401);
  });
});

describe('POST /auth/refresh', () => {
  it('exige l’en-tête anti-CSRF et le cookie', async () => {
    const s = await register(t.app);
    expect((await post('/auth/refresh').set('Cookie', s.cookie)).status).toBe(403);
    expect((await post('/auth/refresh').set(CSRF)).status).toBe(401);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', 'spark_rt=nimporte-quoi-de-suffisamment-long')).status).toBe(401);
  });

  it('fait tourner le jeton : l’ancien est consommé, le nouveau fonctionne', async () => {
    const s = await register(t.app);
    const r1 = await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie);
    expect(r1.status).toBe(200);
    expect(r1.body.data.user.username).toBe(s.username);
    const next = refreshCookie(r1);
    expect(next).not.toBe(s.cookie);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', next)).status).toBe(200);
  });

  it('rejeu immédiat (course légitime) : refusé SANS révoquer la famille', async () => {
    const s = await register(t.app);
    const r1 = await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie);
    const replay = await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie);
    expect(replay.status).toBe(401);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', refreshCookie(r1))).status).toBe(200); // la session survit
  });

  it('rejeu après la fenêtre de tolérance = vol présumé : toute la famille est révoquée et auditée', async () => {
    const strict = await setup({ REFRESH_REUSE_GRACE_SECONDS: '0' });
    try {
      const s = await register(strict.app);
      const r1 = await request(strict.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', s.cookie);
      await new Promise((r) => setTimeout(r, 30));
      const stolen = await request(strict.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', s.cookie);
      expect(stolen.status).toBe(401);
      const legit = await request(strict.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', refreshCookie(r1));
      expect(legit.status).toBe(401); // le jeton « neuf » a aussi été coupé
      const rows = await strict.db.query(`SELECT 1 FROM audit_logs WHERE action = 'auth.refresh_reuse_detected'`);
      expect(rows.rowCount).toBe(1);
    } finally {
      await strict.close();
    }
  });

  it('refresh simultanés avec le même jeton : un seul gagnant', async () => {
    const s = await register(t.app);
    const rs = await Promise.all(Array.from({ length: 6 }, () => post('/auth/refresh').set(CSRF).set('Cookie', s.cookie)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 401)).toHaveLength(5);
  });

  it('refuse un jeton expiré ou d’un compte désactivé', async () => {
    const s = await register(t.app);
    await t.db.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [s.id]);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie)).status).toBe(401);
    const s2 = await register(t.app);
    await t.db.query(`UPDATE users SET is_active = false WHERE id = $1`, [s2.id]);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', s2.cookie)).status).toBe(401);
  });
});

describe('logout', () => {
  it('révoque le jeton, efface le cookie, reste idempotent', async () => {
    const s = await register(t.app);
    const out = await post('/auth/logout').set(CSRF).set('Cookie', s.cookie);
    expect(out.status).toBe(204);
    expect(([] as string[]).concat(out.headers['set-cookie'] ?? []).join(';')).toMatch(/spark_rt=;/);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie)).status).toBe(401);
    expect((await post('/auth/logout').set(CSRF)).status).toBe(204);
    expect((await post('/auth/logout')).status).toBe(403); // sans en-tête anti-CSRF
  });

  it('logout-all coupe toutes les sessions de l’utilisateur', async () => {
    const s = await register(t.app);
    const second = await post('/auth/login').send({ email: s.email, password: PASSWORD });
    const cookie2 = refreshCookie(second);
    expect((await post('/auth/logout-all').set(auth(s.token))).status).toBe(204);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie)).status).toBe(401);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', cookie2)).status).toBe(401);
    expect((await post('/auth/logout-all')).status).toBe(401);
  });
});

describe('vérification de l’email', () => {
  it('valide le compte, le jeton est à usage unique', async () => {
    const s = await register(t.app);
    const token = await lastToken(t.db, 'verify-email', s.email);
    expect((await post('/auth/verify-email').send({ token })).status).toBe(200);
    expect((await request(t.app).get('/api/v1/me').set(auth(s.token))).body.data.emailVerified).toBe(true);
    const again = await post('/auth/verify-email').send({ token });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_TOKEN');
  });

  it('refuse jeton inconnu, malformé ou expiré', async () => {
    const s = await register(t.app);
    expect((await post('/auth/verify-email').send({ token: 'a'.repeat(43) })).status).toBe(400);
    expect((await post('/auth/verify-email').send({ token: 'court' })).status).toBe(422);
    expect((await post('/auth/verify-email').send({ token: '../../etc/passwd' + 'a'.repeat(20) })).status).toBe(422);
    const token = await lastToken(t.db, 'verify-email', s.email);
    await t.db.query(`UPDATE one_time_tokens SET expires_at = now() - interval '1 second'`);
    expect((await post('/auth/verify-email').send({ token })).status).toBe(400);
  });

  it('après vérification du chef, ses invitations d’équipe en attente partent', async () => {
    const p = payload('HAS_TEAM');
    const res = await post('/auth/register').send(p);
    const token = await lastToken(t.db, 'verify-email', p.email);
    expect((await post('/auth/verify-email').send({ token })).status).toBe(200);
    const mail = (await t.db.query(`SELECT to_email, payload FROM email_outbox WHERE template = 'team-invitation'`)).rows as { to_email: string; payload: Record<string, unknown> }[];
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to_email).toBe(p.team.memberEmails[0]);
    expect(mail[0]!.payload.teamName).toBe(p.team.name);
    const inv = (await t.db.query(`SELECT token_hash, expires_at FROM team_invitations`)).rows[0]!;
    expect(inv.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(inv.token_hash).not.toBe(mail[0]!.payload.token); // seul le hachage est en base
    void res;
  });

  it('renvoi : nécessite une session, invalide l’ancien lien', async () => {
    const s = await register(t.app);
    const old = await lastToken(t.db, 'verify-email', s.email);
    expect((await post('/auth/resend-verification')).status).toBe(401);
    expect((await post('/auth/resend-verification').set(auth(s.token))).status).toBe(202);
    expect((await post('/auth/verify-email').send({ token: old })).status).toBe(400);
    const fresh = await t.db.query<{ payload: { token: string } }>(`SELECT payload FROM email_outbox WHERE template = 'verify-email' ORDER BY created_at DESC, id DESC LIMIT 1`);
    expect((await post('/auth/verify-email').send({ token: fresh.rows[0]!.payload.token })).status).toBe(200);
  });
});

describe('mot de passe oublié / réinitialisation', () => {
  it('forgot : 202 identique que le compte existe ou non, email uniquement si le compte existe', async () => {
    const s = await register(t.app);
    const known = await post('/auth/forgot-password').send({ email: s.email });
    const unknown = await post('/auth/forgot-password').send({ email: 'fantome@example.test' });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(await count(`SELECT count(*)::int n FROM email_outbox WHERE template = 'reset-password'`)).toBe(1);
  });

  it('reset : change le mot de passe, coupe toutes les sessions, jeton à usage unique', async () => {
    const s = await register(t.app);
    await post('/auth/forgot-password').send({ email: s.email });
    const token = await lastToken(t.db, 'reset-password', s.email);
    const next = 'Nouvelle-Phrase-2027!';
    expect((await post('/auth/reset-password').send({ token, password: next })).status).toBe(200);
    expect((await post('/auth/login').send({ email: s.email, password: PASSWORD })).status).toBe(401);
    expect((await post('/auth/login').send({ email: s.email, password: next })).status).toBe(200);
    expect((await post('/auth/refresh').set(CSRF).set('Cookie', s.cookie)).status).toBe(401);
    expect((await post('/auth/reset-password').send({ token, password: 'Encore-Une-Autre-9!' })).status).toBe(400);
    expect((await request(t.app).get('/api/v1/me').set(auth(s.token))).body.data.emailVerified).toBe(true);
  });

  it('un mot de passe faible est refusé SANS consommer le jeton', async () => {
    const s = await register(t.app);
    await post('/auth/forgot-password').send({ email: s.email });
    const token = await lastToken(t.db, 'reset-password', s.email);
    expect((await post('/auth/reset-password').send({ token, password: 'password123' })).status).toBe(422);
    expect((await post('/auth/reset-password').send({ token, password: 'Phrase-Solide-2027!' })).status).toBe(200);
  });

  it('deux réinitialisations simultanées avec le même jeton : une seule réussit', async () => {
    const s = await register(t.app);
    await post('/auth/forgot-password').send({ email: s.email });
    const token = await lastToken(t.db, 'reset-password', s.email);
    const rs = await Promise.all(['Phrase-Solide-A-2027!', 'Phrase-Solide-B-2027!', 'Phrase-Solide-C-2027!'].map((password) => post('/auth/reset-password').send({ token, password })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 400)).toHaveLength(2);
  });

  it('un nouveau forgot invalide le lien précédent ; un lien expiré est refusé', async () => {
    const s = await register(t.app);
    await post('/auth/forgot-password').send({ email: s.email });
    const first = await lastToken(t.db, 'reset-password', s.email);
    await post('/auth/forgot-password').send({ email: s.email });
    expect((await post('/auth/reset-password').send({ token: first, password: 'Phrase-Solide-2027!' })).status).toBe(400);
    const second = (await t.db.query<{ payload: { token: string } }>(`SELECT payload FROM email_outbox WHERE template = 'reset-password' ORDER BY created_at DESC, id DESC LIMIT 1`)).rows[0]!.payload.token;
    await t.db.query(`UPDATE one_time_tokens SET expires_at = now() - interval '1 second' WHERE purpose = 'RESET_PASSWORD'`);
    expect((await post('/auth/reset-password').send({ token: second, password: 'Phrase-Solide-2027!' })).status).toBe(400);
  });
});

describe('limitation de débit', () => {
  it('login : seuls les ÉCHECS comptent, par compte et par IP ; 429 ensuite', async () => {
    const rl = await setup({ RATE_LIMIT_ENABLED: 'true', RL_LOGIN_FAILS_PER_15MIN_ACCOUNT: '3', RL_LOGIN_FAILS_PER_15MIN_IP: '50' });
    try {
      const s = await register(rl.app);
      const login = (email: string, password: string) => request(rl.app).post('/api/v1/auth/login').send({ email, password });
      for (let i = 0; i < 5; i++) expect((await login(s.email, PASSWORD)).status).toBe(200); // les succès ne comptent pas
      for (let i = 0; i < 3; i++) expect((await login(s.email, 'faux-mot-de-passe')).status).toBe(401);
      const blocked = await login(s.email, 'faux-mot-de-passe');
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect((await login('autre@example.test', 'faux-mot-de-passe')).status).toBe(401); // un autre compte n'est pas touché
    } finally {
      await rl.close();
    }
  });

  it('forgot-password : plafonné par adresse', async () => {
    const rl = await setup({ RATE_LIMIT_ENABLED: 'true', RL_EMAIL_FLOW_PER_HOUR: '2' });
    try {
      const forgot = () => request(rl.app).post('/api/v1/auth/forgot-password').send({ email: 'x@example.test' });
      expect((await forgot()).status).toBe(202);
      expect((await forgot()).status).toBe(202);
      expect((await forgot()).status).toBe(429);
    } finally {
      await rl.close();
    }
  });
});

void markVerified;
