import type { Request, RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import type { Config } from '../config/env';
import { errorBody } from './error';

type KeyFn = (req: Request) => string;

const ip: KeyFn = (req) => ipKeyGenerator(req.ip ?? 'unknown');
const emailFromBody = (req: Request): string | null => {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' && email.length <= 254 ? email.trim().toLowerCase() : null;
};

export interface Limiters {
  global: RequestHandler;
  loginIp: RequestHandler;
  loginAccount: RequestHandler;
  register: RequestHandler;
  forgotIp: RequestHandler;
  forgotAccount: RequestHandler;
  perUserEmailFlow: RequestHandler;
  perUserSensitive: RequestHandler;
  contact: RequestHandler;
}

/**
 * Limiteurs en mémoire (une instance d'API en v1). Avec plusieurs réplicas, brancher un store
 * Redis (rate-limit-redis) pour partager les compteurs.
 */
export function createLimiters(config: Config): Limiters {
  const pass: RequestHandler = (_req, _res, next) => next();
  if (!config.RATE_LIMIT_ENABLED) {
    return Object.fromEntries(
      ['global', 'loginIp', 'loginAccount', 'register', 'forgotIp', 'forgotAccount', 'perUserEmailFlow', 'perUserSensitive', 'contact'].map((k) => [k, pass]),
    ) as unknown as Limiters;
  }
  const make = (windowMs: number, limit: number, key: KeyFn, skipSuccessfulRequests = false): RequestHandler =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skipSuccessfulRequests,
      keyGenerator: key,
      handler: (req, res) => {
        res.status(429).json(errorBody('RATE_LIMITED', 'Trop de requêtes. Réessayez plus tard.', req.id));
      },
    });
  const MIN = 60_000;
  const QUARTER = 15 * MIN;
  const HOUR = 60 * MIN;
  return {
    global: make(MIN, config.RL_GLOBAL_PER_MIN, ip),
    // Seuls les échecs comptent : un utilisateur légitime n'est jamais bloqué par ses succès.
    loginIp: make(QUARTER, config.RL_LOGIN_FAILS_PER_15MIN_IP, ip, true),
    loginAccount: make(QUARTER, config.RL_LOGIN_FAILS_PER_15MIN_ACCOUNT, (r) => `acct:${emailFromBody(r) ?? ip(r)}`, true),
    register: make(QUARTER, config.RL_REGISTER_PER_15MIN_IP, ip),
    forgotIp: make(HOUR, config.RL_EMAIL_FLOW_PER_HOUR * 4, ip),
    forgotAccount: make(HOUR, config.RL_EMAIL_FLOW_PER_HOUR, (r) => `fp:${emailFromBody(r) ?? ip(r)}`),
    perUserEmailFlow: make(HOUR, config.RL_EMAIL_FLOW_PER_HOUR, (r) => `u:${r.user?.id ?? ip(r)}`),
    perUserSensitive: make(QUARTER, config.RL_LOGIN_FAILS_PER_15MIN_ACCOUNT, (r) => `u:${r.user?.id ?? ip(r)}`, true),
    contact: make(HOUR, config.RL_CONTACT_PER_HOUR_IP, ip),
  };
}
