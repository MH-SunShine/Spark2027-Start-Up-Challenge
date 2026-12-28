import { randomUUID } from 'node:crypto';
import type { CookieOptions, Response } from 'express';
import type { Queryable } from '../../db/pool';
import type { AppContext } from '../../context';
import { hashIp, randomToken, sha256 } from '../../lib/crypto';
import { audit } from '../../lib/audit';

export const REFRESH_COOKIE = 'spark_rt';
const COOKIE_PATH = '/api/v1/auth'; // le cookie n'est envoyé qu'aux routes d'authentification

export interface ClientMeta {
  ip?: string;
  userAgent?: string;
}

export interface IssuedRefresh {
  token: string;
  expiresAt: Date;
}

const ua = (m: ClientMeta) => (m.userAgent ?? '').slice(0, 255) || null;

/** Crée un jeton de rafraîchissement (nouvelle « famille » si familyId est omis). */
export async function issueRefreshToken(
  ctx: AppContext,
  q: Queryable,
  userId: string,
  meta: ClientMeta,
  familyId: string = randomUUID(),
): Promise<IssuedRefresh> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ctx.config.REFRESH_TTL_DAYS * 86_400_000);
  await q.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at, user_agent, ip_hash) VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, sha256(token), familyId, expiresAt, ua(meta), hashIp(meta.ip, ctx.config.IP_HASH_SALT)],
  );
  return { token, expiresAt };
}

export type RotateResult =
  | { kind: 'ok'; userId: string; refresh: IssuedRefresh }
  | { kind: 'invalid' }
  | { kind: 'reuse'; userId: string };

/**
 * Rotation atomique : l'UPDATE conditionnel garantit qu'un jeton ne peut être consommé qu'une fois,
 * même sous requêtes concurrentes. Un jeton déjà consommé qui revient APRÈS la fenêtre de tolérance
 * est un signe de vol : toute la famille de sessions est révoquée.
 */
export async function rotateRefreshToken(ctx: AppContext, raw: string, meta: ClientMeta): Promise<RotateResult> {
  const hash = sha256(raw);
  const outcome = await ctx.db.tx(async (c) => {
    const consumed = await c.query<{ user_id: string; family_id: string }>(
      `UPDATE refresh_tokens rt SET revoked_at = now()
        FROM users u
        WHERE rt.token_hash = $1 AND rt.revoked_at IS NULL AND rt.expires_at > now()
          AND u.id = rt.user_id AND u.is_active
        RETURNING rt.user_id, rt.family_id`,
      [hash],
    );
    const hit = consumed.rows[0];
    if (hit) {
      const refresh = await issueRefreshToken(ctx, c, hit.user_id, meta, hit.family_id);
      return { kind: 'ok', userId: hit.user_id, refresh } as const;
    }
    const known = await c.query<{ user_id: string; revoked_at: Date | null; replay_age: number | null }>(
      `SELECT user_id, revoked_at, extract(epoch FROM (now() - revoked_at))::float AS replay_age
         FROM refresh_tokens WHERE token_hash = $1`,
      [hash],
    );
    const row = known.rows[0];
    if (row?.revoked_at && (row.replay_age ?? 0) > ctx.config.REFRESH_REUSE_GRACE_SECONDS) {
      return { kind: 'reuse', userId: row.user_id } as const;
    }
    return { kind: 'invalid' } as const;
  });

  if (outcome.kind === 'reuse') {
    // Hors de la transaction précédente : la révocation doit être validée même si la requête échoue ensuite.
    const cut = await ctx.db.query(
      `UPDATE refresh_tokens SET revoked_at = now()
        WHERE revoked_at IS NULL AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
      [hash],
    );
    // Idempotent : on n'alerte que si cette détection a réellement coupé une session encore active
    // (un jeton déjà révoqué par logout / changement de mot de passe qui revient ne déclenche rien).
    if ((cut.rowCount ?? 0) > 0) {
      await audit(ctx.db, { actorId: outcome.userId, action: 'auth.refresh_reuse_detected', entity: 'user', entityId: outcome.userId });
      ctx.logger.warn({ userId: outcome.userId }, 'refresh_token_reuse_detected');
    }
  }
  return outcome;
}

export async function revokeRefreshToken(q: Queryable, raw: string): Promise<void> {
  await q.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [sha256(raw)]);
}

export async function revokeAllUserSessions(q: Queryable, userId: string): Promise<void> {
  await q.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
}

const cookieOptions = (ctx: AppContext): CookieOptions => ({
  httpOnly: true,
  secure: ctx.config.COOKIE_SECURE,
  sameSite: 'lax',
  path: COOKIE_PATH,
  domain: ctx.config.COOKIE_DOMAIN,
});

export function setRefreshCookie(ctx: AppContext, res: Response, refresh: IssuedRefresh): void {
  res.cookie(REFRESH_COOKIE, refresh.token, { ...cookieOptions(ctx), expires: refresh.expiresAt });
}

export function clearRefreshCookie(ctx: AppContext, res: Response): void {
  res.clearCookie(REFRESH_COOKIE, cookieOptions(ctx));
}
