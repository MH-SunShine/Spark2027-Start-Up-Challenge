import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, lastToken, markVerified, PASSWORD, register, resetDb, setup, type Session, type TestEnv } from './helpers';

let t: TestEnv;
const api = (m: 'get' | 'post' | 'delete', path: string, token?: string) => {
  const r = request(t.app)[m](`/api/v1${path}`);
  return token ? r.set(auth(token)) : r;
};

beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.close());
beforeEach(() => resetDb(t.db));

const teamOf = async (leaderId: string) => (await t.db.query<{ id: string; slug: string }>(`SELECT id, slug FROM teams WHERE leader_id = $1`, [leaderId])).rows[0]!;

async function leaderWithTeam(size = 3, emails: string[] = []): Promise<Session & { teamId: string; slug: string }> {
  const s = await register(t.app, 'HAS_TEAM', { team: { name: `Équipe ${Math.random().toString(36).slice(2, 8)}`, size, memberEmails: emails } });
  const team = await teamOf(s.id);
  return { ...s, teamId: team.id, slug: team.slug };
}

describe('POST /teams', () => {
  it('crée une équipe dont le créateur est chef ; une seconde équipe est refusée', async () => {
    const s = await register(t.app);
    const res = await api('post', '/teams', s.token).send({ name: 'Les Étincelles', size: 4, memberEmails: ['ami@example.test'] });
    expect(res.status).toBe(201);
    expect(res.body.data.slug).toMatch(/^les-etincelles-[a-z0-9]{5}$/);
    const again = await api('post', '/teams', s.token).send({ name: 'Autre Équipe', size: 2 });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_IN_TEAM');
    expect((await api('post', '/teams').send({ name: 'Sans Auth', size: 2 })).status).toBe(401);
  });

  it('valide la taille (1 à 5) et les invités', async () => {
    const s = await register(t.app);
    for (const body of [{ name: 'Ok Team', size: 0 }, { name: 'Ok Team', size: 6 }, { name: 'ab', size: 3 }, { name: 'Ok Team', size: 2, memberEmails: ['a@x.io', 'b@x.io'] }, { name: 'Ok Team', size: 3, leaderId: s.id }]) {
      expect((await api('post', '/teams', s.token).send(body)).status).toBe(422);
    }
  });
});

describe('GET /teams/:slug', () => {
  it('liste les membres ; le code d’adhésion n’est visible que du chef ; profils privés masqués aux tiers', async () => {
    const leader = await leaderWithTeam(3);
    const mate = await register(t.app, 'NO_IDEA', { university: undefined });
    await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, mate.id]);
    await t.db.query(`UPDATE users SET is_profile_public = false, university = 'USTO-MB' WHERE id = $1`, [mate.id]);
    const stranger = await register(t.app);

    expect((await api('get', `/teams/${leader.slug}`)).status).toBe(401);
    const asLeader = await api('get', `/teams/${leader.slug}`, leader.token);
    expect(asLeader.body.data.joinCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(asLeader.body.data).toMatchObject({ membersCount: 2, freeSlots: 1, maxSize: 3 });
    expect(asLeader.body.data.members[0].teamRole).toBe('LEADER');
    expect(asLeader.body.data.members[1].university).toBe('USTO-MB'); // coéquipier : détail visible

    const asStranger = await api('get', `/teams/${leader.slug}`, stranger.token);
    expect(asStranger.body.data.joinCode).toBeUndefined();
    expect(asStranger.body.data.members[1].university).toBeNull(); // profil privé masqué
    expect(JSON.stringify(asStranger.body)).not.toMatch(/@example\.test/); // aucun email
    expect((await api('get', '/teams/inconnue-xxxxx', stranger.token)).status).toBe(404);
    expect((await api('get', '/teams/Bad_Slug!', stranger.token)).status).toBe(422);
  });
});

describe('invitations', () => {
  it('flux complet : vérification du chef → email → acceptation à usage unique par le bon compte', async () => {
    const mateEmail = 'coequipier@example.test';
    const leader = await leaderWithTeam(3, [mateEmail]);
    await request(t.app).post('/api/v1/auth/verify-email').send({ token: await lastToken(t.db, 'verify-email', leader.email) });
    const token = await lastToken(t.db, 'team-invitation', mateEmail);

    const mate = await register(t.app, 'NO_IDEA', { email: mateEmail });
    const stranger = await register(t.app);
    // un autre compte, même avec le jeton, ne peut pas l'utiliser — et le jeton n'est pas brûlé
    const wrong = await api('post', '/invitations/accept', stranger.token).send({ token });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_TOKEN');
    expect((await api('post', '/invitations/accept').send({ token })).status).toBe(401);

    const ok = await api('post', '/invitations/accept', mate.token).send({ token });
    expect(ok.status).toBe(200);
    expect(ok.body.data.teamId).toBe(leader.teamId);
    expect((await api('post', '/invitations/accept', mate.token).send({ token })).status).toBe(400); // usage unique
    expect((await t.db.query(`SELECT count(*)::int n FROM team_members WHERE team_id = $1`, [leader.teamId])).rows[0]!.n).toBe(2);
  });

  it('équipe pleine : 409 TEAM_FULL et l’invitation reste valable (transaction annulée)', async () => {
    const mateEmail = 'tard@example.test';
    const leader = await leaderWithTeam(1, []); // équipe d'une seule place, déjà occupée
    await markVerified(t.db, leader.id);
    // invitation créée avant (via la base) pour isoler le cas « pleine »
    await t.db.query(`UPDATE teams SET max_size = 2 WHERE id = $1`, [leader.teamId]);
    const inv = await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: [mateEmail] });
    expect(inv.status).toBe(202);
    const token = await lastToken(t.db, 'team-invitation', mateEmail);
    const filler = await register(t.app);
    await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, filler.id]);

    const mate = await register(t.app, 'NO_IDEA', { email: mateEmail });
    const full = await api('post', '/invitations/accept', mate.token).send({ token });
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe('TEAM_FULL');
    expect((await t.db.query(`SELECT status FROM team_invitations WHERE invited_email = $1`, [mateEmail])).rows[0]!.status).toBe('PENDING');
  });

  it('déjà dans une équipe : 409 ALREADY_IN_TEAM', async () => {
    const mateEmail = 'occupe@example.test';
    const leader = await leaderWithTeam(3, [mateEmail]);
    await markVerified(t.db, leader.id);
    await request(t.app).post('/api/v1/auth/verify-email').send({ token: await lastToken(t.db, 'verify-email', leader.email) });
    const token = await lastToken(t.db, 'team-invitation', mateEmail);
    const mate = await register(t.app, 'HAS_TEAM', { email: mateEmail, team: { name: 'Autre Groupe', size: 2, memberEmails: [] } });
    const res = await api('post', '/invitations/accept', mate.token).send({ token });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_IN_TEAM');
  });

  it('inviter exige : compte vérifié, être chef, quota d’invitations en attente', async () => {
    const leader = await leaderWithTeam(5);
    const other = await register(t.app);
    expect((await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: ['a@x.io'] })).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    await markVerified(t.db, leader.id);
    await markVerified(t.db, other.id);
    expect((await api('post', `/teams/${leader.teamId}/invitations`, other.token).send({ emails: ['a@x.io'] })).status).toBe(403);
    expect((await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: [] })).status).toBe(422);
    expect((await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: [leader.email] })).status).toBe(422);
    expect((await api('post', '/teams/00000000-0000-4000-8000-000000000000/invitations', leader.token).send({ emails: ['a@x.io'] })).status).toBe(404);
    // quota : 10 en attente au maximum
    for (const batch of [['a1@x.io', 'a2@x.io', 'a3@x.io', 'a4@x.io'], ['b1@x.io', 'b2@x.io', 'b3@x.io', 'b4@x.io']]) {
      expect((await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: batch })).status).toBe(202);
    }
    const over = await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: ['c1@x.io', 'c2@x.io', 'c3@x.io'] });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('TOO_MANY_INVITATIONS');
  });

  it('réinviter la même adresse est idempotent (pas de doublon, pas de second email)', async () => {
    const leader = await leaderWithTeam(5);
    await markVerified(t.db, leader.id);
    await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: ['dup@x.io'] });
    const again = await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: ['dup@x.io'] });
    expect(again.body.data.invited).toBe(0);
    expect((await t.db.query(`SELECT count(*)::int n FROM email_outbox WHERE template = 'team-invitation'`)).rows[0]!.n).toBe(1);
  });

  it('CONCURRENCE : 6 acceptations simultanées pour 1 place → exactement 1 réussit, taille jamais dépassée', async () => {
    const leader = await leaderWithTeam(2);
    await markVerified(t.db, leader.id);
    const emails = Array.from({ length: 6 }, (_, i) => `racer${i}@example.test`);
    for (const batch of [emails.slice(0, 3), emails.slice(3)]) {
      expect((await api('post', `/teams/${leader.teamId}/invitations`, leader.token).send({ emails: batch })).status).toBe(202);
    }
    const racers = await Promise.all(emails.map((email) => register(t.app, 'NO_IDEA', { email })));
    const results = await Promise.all(
      racers.map(async (r, i) => api('post', '/invitations/accept', r.token).send({ token: await lastToken(t.db, 'team-invitation', emails[i]!) })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.error.code === 'TEAM_FULL')).toHaveLength(5);
    expect((await t.db.query(`SELECT count(*)::int n FROM team_members WHERE team_id = $1`, [leader.teamId])).rows[0]!.n).toBe(2);
  });
});

describe('garantie au niveau base de données', () => {
  it('le trigger refuse un 6e membre même en contournant l’API', async () => {
    const leader = await leaderWithTeam(5);
    const users = await Promise.all(Array.from({ length: 5 }, () => register(t.app)));
    for (const u of users.slice(0, 4)) await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, u.id]);
    await expect(t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, users[4]!.id])).rejects.toMatchObject({ code: 'SP001' });
  });
  it('une personne ne peut appartenir qu’à une équipe', async () => {
    const a = await leaderWithTeam(3);
    const b = await leaderWithTeam(3);
    await expect(t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [b.teamId, a.id])).rejects.toMatchObject({ code: '23505' });
  });
});

describe('DELETE /teams/:id/members/:userId', () => {
  it('le chef retire un membre ; un membre quitte ; un tiers ou un simple membre ne peut pas retirer autrui', async () => {
    const leader = await leaderWithTeam(4);
    const [m1, m2, outsider] = await Promise.all([register(t.app), register(t.app), register(t.app)]);
    for (const m of [m1, m2]) await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, m.id]);
    const del = (token: string, uid: string) => api('delete', `/teams/${leader.teamId}/members/${uid}`, token);

    expect((await del(m1.token, m2.id)).status).toBe(403); // simple membre
    expect((await del(outsider.token, m2.id)).status).toBe(403); // étranger à l'équipe
    expect((await del(leader.token, outsider.id)).status).toBe(404); // pas membre
    expect((await del(leader.token, m2.id)).status).toBe(204);
    expect((await del(m1.token, m1.id)).status).toBe(204); // quitte
    expect((await t.db.query(`SELECT count(*)::int n FROM team_members WHERE team_id = $1`, [leader.teamId])).rows[0]!.n).toBe(1);
  });

  it('le chef qui part transmet la direction ; le dernier membre qui part supprime l’équipe', async () => {
    const leader = await leaderWithTeam(3);
    const m = await register(t.app);
    await t.db.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, [leader.teamId, m.id]);
    expect((await api('delete', `/teams/${leader.teamId}/members/${leader.id}`, leader.token)).status).toBe(204);
    expect((await t.db.query(`SELECT leader_id FROM teams WHERE id = $1`, [leader.teamId])).rows[0]!.leader_id).toBe(m.id);
    expect((await api('delete', `/teams/${leader.teamId}/members/${m.id}`, m.token)).status).toBe(204);
    expect((await t.db.query(`SELECT 1 FROM teams WHERE id = $1`, [leader.teamId])).rowCount).toBe(0);
  });
});

void PASSWORD;
