import type { AppContext, AuthUser } from '../../context';
import { STAFF_ROLES } from '../../context';
import { audit } from '../../lib/audit';
import { unauthorized, notFound, unprocessable } from '../../lib/errors';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../../lib/passwords';
import { revokeAllUserSessions, type ClientMeta } from '../auth/sessions';
import { startSession, type SessionResult } from '../auth/auth.service';
import { detachFromCurrentTeam } from '../teams/teams.service';
import { findUserById, toSelfDto, type UserRow } from './users.repo';
import type { z } from 'zod';
import type { updateMeSchema } from './users.schema';

const skillsOf = (ctx: AppContext, userId: string) =>
  ctx.db.query<{ id: number; name: string; category: string; level: number }>(
    `SELECT s.id, s.name, s.category, us.level FROM user_skills us JOIN skills s ON s.id = us.skill_id WHERE us.user_id = $1 ORDER BY s.name`,
    [userId],
  );
const linksOf = (ctx: AppContext, userId: string) =>
  ctx.db.query<{ kind: string; url: string }>(`SELECT kind, url FROM profile_links WHERE user_id = $1 ORDER BY kind`, [userId]);
const interestsOf = (ctx: AppContext, userId: string) =>
  ctx.db.query<{ theme: string }>(`SELECT theme FROM user_interests WHERE user_id = $1 ORDER BY theme`, [userId]);
const teamOf = (ctx: AppContext, userId: string) =>
  ctx.db.query<{ id: string; name: string; slug: string; role: string; members_count: number; max_size: number }>(
    `SELECT t.id, t.name, t.slug, tm.role, t.max_size,
            (SELECT count(*)::int FROM team_members x WHERE x.team_id = t.id) AS members_count
       FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = $1`,
    [userId],
  );
const ideasOf = (ctx: AppContext, userId: string) =>
  ctx.db.query<{ id: string; title: string; summary: string; theme: string; status: string }>(
    `SELECT id, title, summary, theme, status FROM ideas WHERE author_id = $1 ORDER BY created_at DESC LIMIT 5`,
    [userId],
  );

/** Profil complet du titulaire du compte. */
export async function getMe(ctx: AppContext, userId: string) {
  const user = await findUserById(ctx.db, userId);
  if (!user) throw notFound();
  const [skills, links, interests, team, ideas] = await Promise.all([
    skillsOf(ctx, userId), linksOf(ctx, userId), interestsOf(ctx, userId), teamOf(ctx, userId), ideasOf(ctx, userId),
  ]);
  const t = team.rows[0];
  return {
    ...toSelfDto(user),
    skills: skills.rows,
    links: links.rows,
    interests: interests.rows.map((r) => r.theme),
    team: t ? { id: t.id, name: t.name, slug: t.slug, role: t.role, membersCount: t.members_count, maxSize: t.max_size } : null,
    ideas: ideas.rows,
  };
}

// Correspondance champ API → colonne SQL : seuls ces couples peuvent apparaître dans l'UPDATE.
const COLUMN: Record<string, string> = {
  fullName: 'full_name', username: 'username', phone: 'phone', bio: 'bio',
  university: 'university', studyLevel: 'study_level', isProfilePublic: 'is_profile_public',
};

export async function updateMe(ctx: AppContext, userId: string, patch: z.infer<typeof updateMeSchema>) {
  const entries = Object.entries(patch).filter(([k, v]) => k in COLUMN && v !== undefined);
  const sets = entries.map(([k], i) => `${COLUMN[k]} = $${i + 2}`);
  await ctx.db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, [userId, ...entries.map(([, v]) => v)]);
  return getMe(ctx, userId);
}

export async function changePassword(ctx: AppContext, auth: AuthUser, current: string, next: string, meta: ClientMeta): Promise<SessionResult> {
  const user = await findUserById(ctx.db, auth.id);
  if (!user || !(await verifyPassword(user.password_hash, current))) {
    throw unauthorized('INVALID_CREDENTIALS', 'Mot de passe actuel incorrect.');
  }
  if (current === next) throw unprocessable('VALIDATION_ERROR', 'Données invalides.', [{ path: 'newPassword', message: "Doit différer de l'ancien.", code: 'custom' }]);
  const policy = checkPasswordPolicy(next, { username: user.username, email: user.email });
  if (policy) throw unprocessable('VALIDATION_ERROR', 'Données invalides.', [{ path: 'newPassword', message: policy, code: 'custom' }]);

  const hash = await hashPassword(next);
  return ctx.db.tx(async (c) => {
    await c.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [user.id, hash]);
    await revokeAllUserSessions(c, user.id); // coupe les autres appareils
    await audit(c, { actorId: user.id, action: 'user.change_password', entity: 'user', entityId: user.id });
    return startSession(ctx, c, user, meta); // l'appareil courant reçoit une session neuve
  });
}

export async function deleteAccount(ctx: AppContext, auth: AuthUser, password: string): Promise<void> {
  const user = await findUserById(ctx.db, auth.id);
  if (!user || !(await verifyPassword(user.password_hash, password))) {
    throw unauthorized('INVALID_CREDENTIALS', 'Mot de passe incorrect.');
  }
  await ctx.db.tx(async (c) => {
    await detachFromCurrentTeam(c, user.id); // transfert de leadership ou suppression de l'équipe vide
    await c.query(`DELETE FROM users WHERE id = $1`, [user.id]); // cascade : profil, compétences, liens, sessions, idées
    await audit(c, { actorId: null, action: 'user.delete', entity: 'user', entityId: user.id });
  });
}

/**
 * Profil d'un autre participant. Règle de visibilité : soi-même, staff, coéquipier, ou profil public.
 * Un profil privé hors de ces cas renvoie 404 (indiscernable d'un compte inexistant).
 * Email et téléphone ne sont JAMAIS exposés ici, sauf à soi-même ou au staff.
 */
export async function getPublicProfile(ctx: AppContext, viewer: AuthUser, username: string) {
  const { rows } = await ctx.db.query<UserRow & { team_id: string | null; team_name: string | null; team_slug: string | null; team_role: string | null }>(
    `SELECT u.id, u.full_name, u.username, u.email, u.phone, u.role, u.registration_mode, u.bio, u.university, u.study_level,
            u.is_profile_public, u.email_verified_at, u.is_active, u.created_at, u.password_hash,
            t.id AS team_id, t.name AS team_name, t.slug AS team_slug, tm.role AS team_role
       FROM users u
       LEFT JOIN team_members tm ON tm.user_id = u.id
       LEFT JOIN teams t ON t.id = tm.team_id
      WHERE u.username = $1 AND u.is_active`,
    [username],
  );
  const u = rows[0];
  if (!u) throw notFound('Profil introuvable.');

  const isSelf = u.id === viewer.id;
  const isStaff = STAFF_ROLES.includes(viewer.role);
  let isTeammate = false;
  if (u.team_id && !isSelf) {
    const mine = await ctx.db.query(`SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2`, [u.team_id, viewer.id]);
    isTeammate = (mine.rowCount ?? 0) > 0;
  }
  const canSee = isSelf || isStaff || isTeammate || u.is_profile_public;
  if (!canSee) throw notFound('Profil introuvable.');

  const [skills, links, interests] = await Promise.all([skillsOf(ctx, u.id), linksOf(ctx, u.id), interestsOf(ctx, u.id)]);
  return {
    id: u.id,
    username: u.username,
    fullName: u.full_name,
    role: u.role,
    registrationMode: u.registration_mode,
    bio: u.bio,
    university: u.university,
    studyLevel: u.study_level,
    skills: skills.rows,
    interests: interests.rows.map((r) => r.theme),
    links: links.rows,
    team: u.team_id ? { id: u.team_id, name: u.team_name, slug: u.team_slug, role: u.team_role } : null,
    ...(isSelf || isStaff ? { contact: { email: u.email, phone: u.phone } } : {}),
  };
}
