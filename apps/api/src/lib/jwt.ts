import jwt from 'jsonwebtoken';
import type { Config } from '../config/env';

const ISSUER = 'spark-api';
const AUDIENCE = 'spark-web';

export interface AccessClaims {
  sub: string;
  typ: 'access';
}

export function signAccessToken(config: Pick<Config, 'JWT_ACCESS_SECRET' | 'ACCESS_TTL_SECONDS'>, userId: string): string {
  const claims: AccessClaims = { sub: userId, typ: 'access' };
  return jwt.sign(claims, config.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: config.ACCESS_TTL_SECONDS,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

/** Retourne l'identifiant utilisateur, ou null si le jeton est invalide, expiré ou d'un autre type. */
export function verifyAccessToken(config: Pick<Config, 'JWT_ACCESS_SECRET'>, token: string): string | null {
  try {
    const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'], // jamais « none » ni algorithme choisi par le jeton
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (typeof payload === 'string' || payload.typ !== 'access' || typeof payload.sub !== 'string') return null;
    return payload.sub;
  } catch {
    return null;
  }
}
