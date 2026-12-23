import type { RequestHandler } from 'express';
import type { AppContext, AuthUser, Role } from '../context';
import { forbidden, unauthorized, AppError } from '../lib/errors';
import { verifyAccessToken } from '../lib/jwt';

interface UserRow {
  id: string;
  role: Role;
  username: string;
  email: string;
  full_name: string;
  email_verified_at: Date | null;
  is_active: boolean;
}

const BEARER = /^Bearer ([A-Za-z0-9\-_.]+)$/;

/**
 * Authentifie la requête : signature JWT valide, puis rechargement de l'utilisateur en base.
 * Le rôle et l'état du compte viennent TOUJOURS de la base (jamais du jeton) : un compte désactivé
 * ou rétrogradé perd ses droits immédiatement, sans attendre l'expiration du jeton.
 */
export function authenticate(ctx: AppContext): RequestHandler {
  return async (req, _res, next) => {
    const match = BEARER.exec(req.headers.authorization ?? '');
    const userId = match?.[1] ? verifyAccessToken(ctx.config, match[1]) : null;
    if (!userId) throw unauthorized('UNAUTHENTICATED', 'Authentification requise.');

    const { rows } = await ctx.db.query<UserRow>(
      `SELECT id, role, username, email, full_name, email_verified_at, is_active FROM users WHERE id = $1`,
      [userId],
    );
    const row = rows[0];
    if (!row || !row.is_active) throw unauthorized('UNAUTHENTICATED', 'Authentification requise.');

    const user: AuthUser = {
      id: row.id,
      role: row.role,
      username: row.username,
      email: row.email,
      fullName: row.full_name,
      emailVerified: row.email_verified_at !== null,
    };
    req.user = user;
    next();
  };
}

/** Autorise uniquement les rôles listés (refus par défaut). À placer après `authenticate`. */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw unauthorized();
    if (!roles.includes(req.user.role)) throw forbidden();
    next();
  };
}

export const requireVerifiedEmail: RequestHandler = (req, _res, next) => {
  if (!req.user) throw unauthorized();
  if (!req.user.emailVerified) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Vérifiez votre adresse email pour utiliser cette fonction.');
  }
  next();
};

/** Défense en profondeur CSRF pour les routes qui s'appuient sur le cookie de rafraîchissement. */
export const requireCsrfHeader: RequestHandler = (req, _res, next) => {
  if (req.get('x-requested-with') !== 'spark-web') throw forbidden('En-tête X-Requested-With manquant.');
  next();
};
