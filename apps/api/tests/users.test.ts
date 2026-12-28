import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, CSRF, markVerified, PASSWORD, refreshCookie, register, resetDb, setRole, setup, type TestEnv } from './helpers';

let t: TestEnv;
const api = (m: 'get' | 'put' | 'patch' | 'post' | 'delete', path: string, token?: string) => {
  const r = request(t.app)[m](`/api/v1${path}`);
  return token ? r.set(auth(token)) : r;
};

beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.close());
beforeEach(() => resetDb(t.db));

describe('GET/PATCH /me', () => {
  it('exige l’authentification et ne renvoie jamais le hachage', async () => {
    expect((await api('get', '/me')).status).toBe(401);
    const s = await register(t.app);
    const res = await api('get', '/me', s.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: s.id, username: s.username, email: s.email, team: null });
    expect(res.body.data.skills).toHaveLength(2);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body)).not.toMatch(/password|argon2/i);
  });

  it('met à jour les champs autorisés, vide un champ avec null', async () => {
    const s = await register(t.app);
    const res = await api('patch', '/me', s.token).send({ fullName: 'Nouveau Nom', bio: 'Développeur full-stack', university: 'USTO-MB', isProfilePublic: false, phone: '+213 550 12 34 56' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ fullName: 'Nouveau Nom', bio: 'Développeur full-stack', university: 'USTO-MB', isProfilePublic: false, phone: '+213550123456' });
    const cleared = await api('patch', '/me', s.token).send({ bio: null });
    expect(cleared.body.data.bio).toBeNull();
  });

  it('refuse de modifier role, email, isActive, id (mass assignment) et le corps vide', async () => {
    const s = await register(t.app);
    for (const body of [{ role: 'ADMIN' }, { email: 'x@y.io' }, { isActive: false }, { id: s.id }, { emailVerified: true }, {}]) {
      expect((await api('patch', '/me', s.token).send(body)).status).toBe(422);
    }
    const row = (await t.db.query(`SELECT role FROM users WHERE id = $1`, [s.id])).rows[0]!;
    expect(row.role).toBe('PARTICIPANT');
  });

  it('username déjà pris → 409, format invalide → 422, bio trop longue → 422', async () => {
    const a = await register(t.app);
    const b = await register(t.app);
    expect((await api('patch', '/me', b.token).send({ username: a.username })).status).toBe(409);
    expect((await api('patch', '/me', b.token).send({ username: 'a b!' })).status).toBe(422);
    expect((await api('patch', '/me', b.token).send({ bio: 'x'.repeat(501) })).status).toBe(422);
  });
});

describe('compétences, centres d’intérêt, liens', () => {
  it('PUT /me/skills remplace la liste ; inconnu ou doublon refusés sans toucher à l’existant', async () => {
    const s = await register(t.app);
    const ok = await api('put', '/me/skills', s.token).send({ skills: [{ skillId: 3, level: 5 }] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.skills.map((k: { id: number }) => k.id)).toEqual([3]);
    expect((await api('put', '/me/skills', s.token).send({ skills: [{ skillId: 3 }, { skillId: 3 }] })).status).toBe(422);
    const unknown = await api('put', '/me/skills', s.token).send({ skills: [{ skillId: 4 }, { skillId: 99999 }] });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe('UNKNOWN_SKILL');
    const after = await api('get', '/me', s.token);
    expect(after.body.data.skills.map((k: { id: number }) => k.id)).toEqual([3]); // l'état précédent est intact (transaction)
    expect((await api('put', '/me/skills', s.token).send({ skills: Array.from({ length: 16 }, (_, i) => ({ skillId: i + 1 })) })).status).toBe(422);
  });

  it('PUT /me/interests et /me/links', async () => {
    const s = await register(t.app);
    const i = await api('put', '/me/interests', s.token).send({ interests: ['IoT', 'fintech'] });
    expect(i.body.data.interests).toEqual(['fintech', 'iot']);
    const l = await api('put', '/me/links', s.token).send({ links: [{ kind: 'github', url: 'https://github.com/someone' }, { kind: 'linkedin', url: 'https://linkedin.com/in/someone' }] });
    expect(l.status).toBe(200);
    expect(l.body.data.links).toHaveLength(2);
  });

  it.each([
    ['javascript:', [{ kind: 'other', url: 'javascript:alert(1)' }]],
    ['data:', [{ kind: 'other', url: 'data:text/html,<script>alert(1)</script>' }]],
    ['file:', [{ kind: 'other', url: 'file:///etc/passwd' }]],
    ['pas une URL', [{ kind: 'other', url: 'pas une url' }]],
    ['type inconnu', [{ kind: 'twitter', url: 'https://x.com/a' }]],
    ['doublon de type', [{ kind: 'github', url: 'https://a.io' }, { kind: 'github', url: 'https://b.io' }]],
    ['URL géante', [{ kind: 'other', url: `https://a.io/${'x'.repeat(3000)}` }]],
  ])('refuse un lien dangereux ou invalide : %s', async (_n, links) => {
    const s = await register(t.app);
    expect((await api('put', '/me/links', s.token).send({ links })).status).toBe(422);
  });
});

describe('POST /me/password', () => {
  it('change le mot de passe, coupe les autres sessions, garde l’appareil courant connecté', async () => {
    const s = await register(t.app);
    const other = await request(t.app).post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD });
    const next = 'Phrase-Solide-Nouvelle-27!';
    const res = await api('post', '/me/password', s.token).send({ currentPassword: PASSWORD, newPassword: next });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    const fresh = refreshCookie(res);
    expect((await request(t.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', other.headers['set-cookie']![0]!.split(';')[0]!)).status).toBe(401);
    expect((await request(t.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', s.cookie)).status).toBe(401);
    expect((await request(t.app).post('/api/v1/auth/refresh').set(CSRF).set('Cookie', fresh)).status).toBe(200);
    expect((await request(t.app).post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD })).status).toBe(401);
    expect((await request(t.app).post('/api/v1/auth/login').send({ email: s.email, password: next })).status).toBe(200);
  });

  it('refuse : mot de passe actuel faux, nouveau identique, nouveau faible, non authentifié', async () => {
    const s = await register(t.app);
    expect((await api('post', '/me/password', s.token).send({ currentPassword: 'faux-faux-faux', newPassword: 'Phrase-Solide-Nouvelle-27!' })).status).toBe(401);
    expect((await api('post', '/me/password', s.token).send({ currentPassword: PASSWORD, newPassword: PASSWORD })).status).toBe(422);
    expect((await api('post', '/me/password', s.token).send({ currentPassword: PASSWORD, newPassword: 'password123' })).status).toBe(422);
    expect((await api('post', '/me/password').send({ currentPassword: PASSWORD, newPassword: 'Phrase-Solide-Nouvelle-27!' })).status).toBe(401);
  });

  it('essais de mot de passe actuel limités par utilisateur (429)', async () => {
    const rl = await setup({ RATE_LIMIT_ENABLED: 'true', RL_LOGIN_FAILS_PER_15MIN_ACCOUNT: '3' });
    try {
      const s = await register(rl.app);
      const attempt = () => request(rl.app).post('/api/v1/me/password').set(auth(s.token)).send({ currentPassword: 'faux-faux-faux', newPassword: 'Phrase-Solide-Nouvelle-27!' });
      for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
      expect((await attempt()).status).toBe(429);
    } finally {
      await rl.close();
    }
  });
});

describe('DELETE /me', () => {
  it('exige le mot de passe, supprime le compte et ses données', async () => {
    const s = await register(t.app);
    expect((await api('delete', '/me', s.token).send({ password: 'faux-faux-faux' })).status).toBe(401);
    expect((await api('delete', '/me', s.token).send({})).status).toBe(422);
    expect((await api('delete', '/me', s.token).send({ password: PASSWORD })).status).toBe(204);
    expect((await api('get', '/me', s.token)).status).toBe(401);
    const left = await t.db.query(`SELECT (SELECT count(*) FROM user_skills)::int AS skills, (SELECT count(*) FROM refresh_tokens)::int AS tokens`);
    expect(left.rows[0]).toEqual({ skills: 0, tokens: 0 });
    expect((await t.db.query(`SELECT 1 FROM audit_logs WHERE action = 'user.delete' AND entity_id = $1`, [s.id])).rowCount).toBe(1);
  });

  it('un chef supprimé transmet la direction au plus ancien membre ; chef seul → équipe supprimée', async () => {
    const leader = await register(t.app, 'HAS_TEAM', { team: { name: 'Les Pionniers', size: 3, memberEmails: [] } });
    const member = await register(t.app);
    const teamId = (await t.db.query(`SELECT id FROM teams WHERE leader_id = $1`, [leader.id])).rows[0]!.id;
    await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [teamId, member.id]);

    expect((await api('delete', '/me', leader.token).send({ password: PASSWORD })).status).toBe(204);
    const team = (await t.db.query(`SELECT leader_id FROM teams WHERE id = $1`, [teamId])).rows[0]!;
    expect(team.leader_id).toBe(member.id);
    expect((await t.db.query(`SELECT role FROM team_members WHERE user_id = $1`, [member.id])).rows[0]!.role).toBe('LEADER');

    expect((await api('delete', '/me', member.token).send({ password: PASSWORD })).status).toBe(204);
    expect((await t.db.query(`SELECT 1 FROM teams WHERE id = $1`, [teamId])).rowCount).toBe(0);
  });
});

describe('GET /participants/:username (visibilité, IDOR)', () => {
  it('profil public : visible, sans email ni téléphone', async () => {
    const a = await register(t.app);
    const b = await register(t.app);
    const res = await api('get', `/participants/${b.username}`, a.token);
    expect(res.status).toBe(200);
    expect(res.body.data.username).toBe(b.username);
    expect(res.body.data.skills).toHaveLength(2);
    expect(res.body.data.contact).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(b.email);
  });

  it('profil privé : 404 pour un inconnu, visible pour un coéquipier, pour soi-même et pour le staff', async () => {
    const owner = await register(t.app, 'HAS_TEAM', { team: { name: 'Équipe Privée', size: 3, memberEmails: [] } });
    const mate = await register(t.app);
    const stranger = await register(t.app);
    const staff = await register(t.app);
    await t.db.query(`UPDATE users SET is_profile_public = false WHERE id = $1`, [owner.id]);
    const teamId = (await t.db.query(`SELECT id FROM teams WHERE leader_id = $1`, [owner.id])).rows[0]!.id;
    await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [teamId, mate.id]);
    await setRole(t.db, staff.id, 'ORGANIZER');

    expect((await api('get', `/participants/${owner.username}`, stranger.token)).status).toBe(404);
    expect((await api('get', `/participants/${owner.username}`, mate.token)).status).toBe(200);
    const self = await api('get', `/participants/${owner.username}`, owner.token);
    expect(self.body.data.contact.email).toBe(owner.email);
    const asStaff = await api('get', `/participants/${owner.username}`, staff.token);
    expect(asStaff.body.data.contact.email).toBe(owner.email);
    // le coéquipier ne reçoit pas les coordonnées
    expect((await api('get', `/participants/${owner.username}`, mate.token)).body.data.contact).toBeUndefined();
  });

  it('inconnu → 404, nom invalide → 422, non authentifié → 401, compte désactivé → 404', async () => {
    const a = await register(t.app);
    const b = await register(t.app);
    expect((await api('get', '/participants/personne_ici', a.token)).status).toBe(404);
    expect((await api('get', '/participants/a%20b', a.token)).status).toBe(422);
    expect((await api('get', `/participants/${b.username}`)).status).toBe(401);
    await t.db.query(`UPDATE users SET is_active = false WHERE id = $1`, [b.id]);
    expect((await api('get', `/participants/${b.username}`, a.token)).status).toBe(404);
  });
});

void markVerified;
