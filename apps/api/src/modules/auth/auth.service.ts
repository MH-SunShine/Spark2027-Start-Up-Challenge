import type { AppContext } from '../../context';
import type { Queryable } from '../../db/pool';
import { audit } from '../../lib/audit';
import { randomToken, sha256 } from '../../lib/crypto';
import { badRequest, unauthorized, unprocessable } from '../../lib/errors';
import { checkPasswordPolicy, burnPasswordCheck, hashPassword, verifyPassword } from '../../lib/passwords';
import { signAccessToken } from '../../lib/jwt';
import { enqueueEmail } from '../mail/outbox';
import { addPendingInvitations, createTeamTx, dispatchInvitationsForLeader } from '../teams/teams.service';
import { findUserByEmail, findUserById, replaceInterests, replaceSkills, toSelfDto, USER_COLUMNS, type UserRow } from '../users/users.repo';
import { issueRefreshToken, rotateRefreshToken, revokeAllUserSessions, type ClientMeta, type IssuedRefresh } from './sessions';
import type { RegisterInput } from './auth.schema';

const VERIFY_TTL_HOURS = 24;
const RESET_TTL_MINUTES = 60;

export interface SessionResult {
  user: ReturnType<typeof toSelfDto>;
  accessToken: string;
  expiresIn: number;
  refresh: IssuedRefresh;
}

const buildSession = (ctx: AppContext, user: UserRow, refresh: IssuedRefresh): SessionResult => ({
  user: toSelfDto(user),
  accessToken: signAccessToken(ctx.config, user.id),
  expiresIn: ctx.config.ACCESS_TTL_SECONDS,
  refresh,
});

async function createOneTimeToken(q: Queryable, userId: string, purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD', ttlMinutes: number): Promise<string> {
  const token = randomToken(32);
  // Un seul jeton actif par finalité : les précédents sont invalidés.
  await q.query(`UPDATE one_time_tokens SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
  await q.query(
    `INSERT INTO one_time_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [userId, purpose, sha256(token), ttlMinutes],
  );
  return token;
}

/** Ouvre une nouvelle session (nouvelle famille de jetons) pour un utilisateur déjà authentifié. */
export async function startSession(ctx: AppContext, q: Queryable, user: UserRow, meta: ClientMeta): Promise<SessionResult> {
  const refresh = await issueRefreshToken(ctx, q, user.id, meta);
  return buildSession(ctx, user, refresh);
}

export async function register(ctx: AppContext, input: RegisterInput, meta: ClientMeta): Promise<SessionResult> {
  const passwordHash = await hashPassword(input.password); // hors transaction : ne bloque pas une connexion pendant le calcul

  return ctx.db.tx(async (c) => {
    const { rows } = await c.query<UserRow>(
      `INSERT INTO users (full_name, username, email, phone, password_hash, registration_mode)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${USER_COLUMNS}`,
      [input.fullName, input.username, input.email, input.phone, passwordHash, input.mode],
    );
    const user = rows[0]!;

    await replaceSkills(c, user.id, input.skills);
    await replaceInterests(c, user.id, input.interests);

    if (input.mode === 'HAS_TEAM') {
      const team = await createTeamTx(c, { leaderId: user.id, name: input.team.name, maxSize: input.team.size, description: input.team.description });
      await addPendingInvitations(c, team.id, input.team.memberEmails, user.id); // envoyées après vérification de l'email
    } else if (input.mode === 'HAS_IDEA') {
      const idea = await c.query<{ id: string }>(
        `INSERT INTO ideas (author_id, title, summary, description, theme, looking_for) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [user.id, input.idea.title, input.idea.summary, input.idea.description ?? null, input.idea.theme, input.idea.lookingFor],
      );
      const needed = input.idea.neededSkills;
      if (needed.length > 0) {
        await c.query(`INSERT INTO idea_skills (idea_id, skill_id, importance) SELECT $1, s, i FROM unnest($2::int[], $3::int[]) AS t(s, i)`, [
          idea.rows[0]!.id,
          needed.map((n) => n.skillId),
          needed.map((n) => n.importance),
        ]);
      }
    }

    const verifyToken = await createOneTimeToken(c, user.id, 'VERIFY_EMAIL', VERIFY_TTL_HOURS * 60);
    await enqueueEmail(c, { to: user.email, template: 'verify-email', payload: { fullName: user.full_name, token: verifyToken } });
    const refresh = await issueRefreshToken(ctx, c, user.id, meta);
    await audit(c, { actorId: user.id, action: 'auth.register', entity: 'user', entityId: user.id, meta: { mode: input.mode } });
    return buildSession(ctx, user, refresh);
  });
}

export async function login(ctx: AppContext, email: string, password: string, meta: ClientMeta): Promise<SessionResult> {
  const invalid = () => unauthorized('INVALID_CREDENTIALS', 'Email ou mot de passe incorrect.');
  const user = await findUserByEmail(ctx.db, email);
  if (!user) {
    await burnPasswordCheck(password); // même coût CPU que pour un compte existant
    throw invalid();
  }
  const ok = await verifyPassword(user.password_hash, password);
  if (!ok || !user.is_active) throw invalid(); // compte désactivé : même message (pas d'énumération)

  return ctx.db.tx(async (c) => {
    await c.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
    const refresh = await issueRefreshToken(ctx, c, user.id, meta);
    return buildSession(ctx, user, refresh);
  });
}

export async function refreshSession(ctx: AppContext, rawToken: string, meta: ClientMeta): Promise<SessionResult> {
  const result = await rotateRefreshToken(ctx, rawToken, meta);
  if (result.kind !== 'ok') throw unauthorized('SESSION_INVALID', 'Session expirée, reconnectez-vous.');
  const user = await findUserById(ctx.db, result.userId);
  if (!user || !user.is_active) throw unauthorized('SESSION_INVALID', 'Session expirée, reconnectez-vous.');
  return buildSession(ctx, user, result.refresh);
}

export async function verifyEmail(ctx: AppContext, token: string): Promise<void> {
  await ctx.db.tx(async (c) => {
    const { rows } = await c.query<{ user_id: string }>(
      `UPDATE one_time_tokens SET used_at = now()
        WHERE token_hash = $1 AND purpose = 'VERIFY_EMAIL' AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [sha256(token)],
    );
    const hit = rows[0];
    if (!hit) throw badRequest('INVALID_TOKEN', 'Lien invalide ou expiré.');
    await c.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [hit.user_id]);
    await dispatchInvitationsForLeader(c, hit.user_id); // les invitations d'équipe en attente peuvent maintenant partir
    await audit(c, { actorId: hit.user_id, action: 'auth.verify_email', entity: 'user', entityId: hit.user_id });
  });
}

export async function resendVerification(ctx: AppContext, userId: string): Promise<void> {
  await ctx.db.tx(async (c) => {
    const user = await findUserById(c, userId);
    if (!user || user.email_verified_at) return; // déjà vérifié : rien à faire
    const token = await createOneTimeToken(c, user.id, 'VERIFY_EMAIL', VERIFY_TTL_HOURS * 60);
    await enqueueEmail(c, { to: user.email, template: 'verify-email', payload: { fullName: user.full_name, token } });
  });
}

export async function forgotPassword(ctx: AppContext, email: string): Promise<void> {
  const user = await findUserByEmail(ctx.db, email);
  if (!user || !user.is_active) return; // la route répond 202 dans tous les cas
  await ctx.db.tx(async (c) => {
    const token = await createOneTimeToken(c, user.id, 'RESET_PASSWORD', RESET_TTL_MINUTES);
    await enqueueEmail(c, { to: user.email, template: 'reset-password', payload: { fullName: user.full_name, token } });
    await audit(c, { actorId: user.id, action: 'auth.forgot_password', entity: 'user', entityId: user.id });
  });
}

export async function resetPassword(ctx: AppContext, token: string, newPassword: string): Promise<void> {
  const tokenHash = sha256(token);
  const found = await ctx.db.query<{ user_id: string; username: string; email: string }>(
    `SELECT u.id AS user_id, u.username, u.email
       FROM one_time_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1 AND t.purpose = 'RESET_PASSWORD' AND t.used_at IS NULL AND t.expires_at > now() AND u.is_active`,
    [tokenHash],
  );
  const who = found.rows[0];
  if (!who) throw badRequest('INVALID_TOKEN', 'Lien invalide ou expiré.');

  const policy = checkPasswordPolicy(newPassword, { username: who.username, email: who.email });
  if (policy) throw unprocessable('VALIDATION_ERROR', 'Données invalides.', [{ path: 'password', message: policy, code: 'custom' }]);

  const hash = await hashPassword(newPassword);
  await ctx.db.tx(async (c) => {
    // Consommation atomique : deux requêtes simultanées avec le même jeton → une seule réussit.
    const used = await c.query<{ user_id: string }>(
      `UPDATE one_time_tokens SET used_at = now()
        WHERE token_hash = $1 AND purpose = 'RESET_PASSWORD' AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [tokenHash],
    );
    if (!used.rows[0]) throw badRequest('INVALID_TOKEN', 'Lien invalide ou expiré.');
    // Recevoir le lien prouve la maîtrise de la boîte mail : l'email est considéré comme vérifié.
    await c.query(`UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [who.user_id, hash]);
    await revokeAllUserSessions(c, who.user_id); // toutes les sessions existantes sont coupées
    await audit(c, { actorId: who.user_id, action: 'auth.reset_password', entity: 'user', entityId: who.user_id });
  });
}
