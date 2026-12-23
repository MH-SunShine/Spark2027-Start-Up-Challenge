import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AppContext, AuthUser } from '../../context';
import type { Queryable } from '../../db/pool';
import { audit } from '../../lib/audit';
import { randomCode, randomToken, sha256 } from '../../lib/crypto';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors';
import { STAFF_ROLES } from '../../context';
import { enqueueEmail } from '../mail/outbox';

const INVITATION_TTL_DAYS = 7;
const MAX_PENDING_INVITATIONS = 10;

const slugify = (name: string): string =>
  name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'team';
const suffix = (): string => Array.from({ length: 5 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('');

export interface CreatedTeam {
  id: string;
  slug: string;
  name: string;
}

/** Crée l'équipe ET inscrit le chef comme membre, dans la transaction de l'appelant. */
export async function createTeamTx(c: Queryable, input: { leaderId: string; name: string; maxSize: number; description?: string | null }): Promise<CreatedTeam> {
  const { rows } = await c.query<CreatedTeam>(
    `INSERT INTO teams (name, slug, join_code, leader_id, max_size, description)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, slug, name`,
    [input.name, `${slugify(input.name)}-${suffix()}`, randomCode(8), input.leaderId, input.maxSize, input.description ?? null],
  );
  const team = rows[0]!;
  await c.query(`INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'LEADER')`, [team.id, input.leaderId]);
  return team;
}

/** Enregistre les invitations SANS les envoyer (token_hash NULL) ; l'envoi attend la vérification de l'email du chef. */
export async function addPendingInvitations(c: Queryable, teamId: string, emails: string[], createdBy: string): Promise<number> {
  if (emails.length === 0) return 0;
  const res = await c.query(
    `INSERT INTO team_invitations (team_id, invited_email, created_by)
     SELECT $1, e, $3 FROM unnest($2::citext[]) AS e ON CONFLICT DO NOTHING`,
    [teamId, emails, createdBy],
  );
  return res.rowCount ?? 0;
}

/** Génère le jeton et met l'email en file pour chaque invitation encore non envoyée. */
export async function dispatchPendingInvitations(c: Queryable, teamId: string): Promise<number> {
  const { rows: info } = await c.query<{ name: string; inviter_name: string }>(
    `SELECT t.name, u.full_name AS inviter_name FROM teams t JOIN users u ON u.id = t.leader_id WHERE t.id = $1`,
    [teamId],
  );
  if (!info[0]) return 0;
  const { rows: pending } = await c.query<{ id: string; invited_email: string }>(
    `SELECT id, invited_email FROM team_invitations
      WHERE team_id = $1 AND status = 'PENDING' AND token_hash IS NULL FOR UPDATE`,
    [teamId],
  );
  for (const inv of pending) {
    const token = randomToken(32);
    await c.query(
      `UPDATE team_invitations SET token_hash = $2, sent_at = now(), expires_at = now() + make_interval(days => $3) WHERE id = $1`,
      [inv.id, sha256(token), INVITATION_TTL_DAYS],
    );
    await enqueueEmail(c, {
      to: inv.invited_email,
      template: 'team-invitation',
      payload: { token, teamName: info[0].name, inviterName: info[0].inviter_name },
    });
  }
  return pending.length;
}

/** Envoie les invitations en attente de toutes les équipes dirigées par l'utilisateur (appelé après vérification de l'email). */
export async function dispatchInvitationsForLeader(c: Queryable, leaderId: string): Promise<void> {
  const { rows } = await c.query<{ id: string }>(`SELECT id FROM teams WHERE leader_id = $1`, [leaderId]);
  for (const t of rows) await dispatchPendingInvitations(c, t.id);
}

/**
 * Retire un membre. Si c'est le chef, le plus ancien membre restant devient chef ;
 * s'il n'y a personne d'autre, l'équipe est supprimée (les invitations partent en cascade).
 */
export async function detachMember(c: PoolClient, teamId: string, userId: string): Promise<void> {
  const { rows } = await c.query<{ leader_id: string }>(`SELECT leader_id FROM teams WHERE id = $1 FOR UPDATE`, [teamId]);
  const team = rows[0];
  if (!team) return;
  if (team.leader_id === userId) {
    const next = await c.query<{ user_id: string }>(
      `SELECT user_id FROM team_members WHERE team_id = $1 AND user_id <> $2 ORDER BY joined_at, user_id LIMIT 1`,
      [teamId, userId],
    );
    const successor = next.rows[0]?.user_id;
    if (!successor) {
      await c.query(`DELETE FROM team_members WHERE team_id = $1`, [teamId]);
      await c.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
      return;
    }
    await c.query(`UPDATE teams SET leader_id = $2 WHERE id = $1`, [teamId, successor]);
    await c.query(`UPDATE team_members SET role = 'LEADER' WHERE team_id = $1 AND user_id = $2`, [teamId, successor]);
  }
  await c.query(`DELETE FROM team_members WHERE team_id = $1 AND user_id = $2`, [teamId, userId]);
}

/** Variante utilisée à la suppression de compte : quitte l'équipe de l'utilisateur, s'il en a une. */
export async function detachFromCurrentTeam(c: PoolClient, userId: string): Promise<void> {
  const { rows } = await c.query<{ team_id: string }>(`SELECT team_id FROM team_members WHERE user_id = $1`, [userId]);
  if (rows[0]) await detachMember(c, rows[0].team_id, userId);
}

export async function removeMember(ctx: AppContext, actor: AuthUser, teamId: string, targetId: string): Promise<void> {
  await ctx.db.tx(async (c) => {
    const { rows } = await c.query<{ leader_id: string }>(`SELECT leader_id FROM teams WHERE id = $1`, [teamId]);
    const team = rows[0];
    if (!team) throw notFound('Équipe introuvable.');
    if (actor.id !== targetId && actor.id !== team.leader_id) throw forbidden("Seul le chef d'équipe peut retirer un membre.");
    const isMember = await c.query(`SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2`, [teamId, targetId]);
    if (isMember.rowCount === 0) throw notFound('Ce participant ne fait pas partie de cette équipe.');
    await detachMember(c, teamId, targetId);
    await audit(c, { actorId: actor.id, action: actor.id === targetId ? 'team.leave' : 'team.remove_member', entity: 'team', entityId: teamId, meta: { target: targetId } });
  });
}

export async function createTeamForUser(
  ctx: AppContext,
  user: AuthUser,
  input: { name: string; size: number; description?: string; memberEmails: string[] },
): Promise<CreatedTeam> {
  if (input.memberEmails.length > input.size - 1) throw unprocessable('TOO_MANY_MEMBERS', "Plus d'invités que de places dans l'équipe.");
  if (input.memberEmails.includes(user.email)) throw unprocessable('SELF_INVITE', 'Vous ne pouvez pas vous inviter vous-même.');
  return ctx.db.tx(async (c) => {
    const team = await createTeamTx(c, { leaderId: user.id, name: input.name, maxSize: input.size, description: input.description });
    await addPendingInvitations(c, team.id, input.memberEmails, user.id);
    if (user.emailVerified) await dispatchPendingInvitations(c, team.id);
    await audit(c, { actorId: user.id, action: 'team.create', entity: 'team', entityId: team.id });
    return team;
  });
}

export async function inviteMembers(ctx: AppContext, user: AuthUser, teamId: string, emails: string[]): Promise<number> {
  return ctx.db.tx(async (c) => {
    const { rows } = await c.query<{ leader_id: string; max_size: number }>(`SELECT leader_id, max_size FROM teams WHERE id = $1 FOR UPDATE`, [teamId]);
    const team = rows[0];
    if (!team) throw notFound('Équipe introuvable.');
    if (team.leader_id !== user.id) throw forbidden("Seul le chef d'équipe peut inviter.");
    if (emails.includes(user.email)) throw unprocessable('SELF_INVITE', 'Vous ne pouvez pas vous inviter vous-même.');
    const pending = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM team_invitations WHERE team_id = $1 AND status = 'PENDING'`,
      [teamId],
    );
    if ((pending.rows[0]?.n ?? 0) + emails.length > MAX_PENDING_INVITATIONS) {
      throw new AppError(409, 'TOO_MANY_INVITATIONS', "Trop d'invitations en attente pour cette équipe.");
    }
    const created = await addPendingInvitations(c, teamId, emails, user.id);
    await dispatchPendingInvitations(c, teamId);
    await audit(c, { actorId: user.id, action: 'team.invite', entity: 'team', entityId: teamId, meta: { count: created } });
    return created;
  });
}

export async function acceptInvitation(ctx: AppContext, user: AuthUser, token: string): Promise<{ teamId: string }> {
  return ctx.db.tx(async (c) => {
    // L'email du compte doit correspondre à celui invité ; sinon réponse identique à « jeton invalide ».
    const { rows } = await c.query<{ team_id: string }>(
      `UPDATE team_invitations SET status = 'ACCEPTED'
        WHERE token_hash = $1 AND status = 'PENDING' AND expires_at > now() AND invited_email = $2
        RETURNING team_id`,
      [sha256(token), user.email],
    );
    const inv = rows[0];
    if (!inv) throw badRequest('INVALID_TOKEN', 'Invitation invalide ou expirée.');
    // Équipe pleine / déjà dans une équipe : l'exception annule aussi le passage à ACCEPTED.
    await c.query(`INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'MEMBER')`, [inv.team_id, user.id]);
    await audit(c, { actorId: user.id, action: 'team.join_by_invitation', entity: 'team', entityId: inv.team_id });
    return { teamId: inv.team_id };
  });
}

interface MemberRow {
  id: string;
  username: string;
  full_name: string;
  university: string | null;
  bio: string | null;
  is_profile_public: boolean;
  role: 'LEADER' | 'MEMBER';
  joined_at: Date;
  skills: { id: number; name: string; level: number }[];
}

export async function getTeamBySlug(ctx: AppContext, viewer: AuthUser, slug: string) {
  const t = await ctx.db.query<{
    id: string; name: string; slug: string; description: string | null; max_size: number; is_open: boolean; leader_id: string; join_code: string; created_at: Date;
  }>(`SELECT id, name, slug, description, max_size, is_open, leader_id, join_code, created_at FROM teams WHERE slug = $1`, [slug]);
  const team = t.rows[0];
  if (!team) throw notFound('Équipe introuvable.');

  const [members, idea] = await Promise.all([
    ctx.db.query<MemberRow>(
      `SELECT u.id, u.username, u.full_name, u.university, u.bio, u.is_profile_public, tm.role, tm.joined_at,
              COALESCE(json_agg(json_build_object('id', s.id, 'name', s.name, 'level', us.level) ORDER BY s.name)
                       FILTER (WHERE s.id IS NOT NULL), '[]') AS skills
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
         LEFT JOIN user_skills us ON us.user_id = u.id
         LEFT JOIN skills s ON s.id = us.skill_id
        WHERE tm.team_id = $1
        GROUP BY u.id, tm.role, tm.joined_at
        ORDER BY (tm.role = 'LEADER') DESC, tm.joined_at`,
      [team.id],
    ),
    ctx.db.query<{ id: string; title: string; summary: string; theme: string }>(
      `SELECT id, title, summary, theme FROM ideas WHERE team_id = $1 AND status = 'PUBLISHED' ORDER BY created_at LIMIT 1`,
      [team.id],
    ),
  ]);

  const viewerInTeam = members.rows.some((m) => m.id === viewer.id);
  const staff = STAFF_ROLES.includes(viewer.role);
  const privileged = viewerInTeam || staff;
  const isLeader = team.leader_id === viewer.id;

  return {
    id: team.id,
    name: team.name,
    slug: team.slug,
    description: team.description,
    maxSize: team.max_size,
    isOpen: team.is_open,
    membersCount: members.rows.length,
    freeSlots: Math.max(0, team.max_size - members.rows.length),
    leaderId: team.leader_id,
    // Le code d'adhésion n'est visible que du chef (et du staff).
    joinCode: isLeader || staff ? team.join_code : undefined,
    createdAt: team.created_at,
    idea: idea.rows[0] ?? null,
    members: members.rows.map((m) => {
      const detail = m.is_profile_public || privileged;
      return {
        id: m.id,
        username: m.username,
        fullName: m.full_name,
        teamRole: m.role,
        university: detail ? m.university : null,
        bio: detail ? m.bio : null,
        skills: detail ? m.skills : [],
        profilePath: `/participants/${m.username}`,
      };
    }),
  };
}
