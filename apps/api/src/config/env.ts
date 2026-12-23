import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const PLACEHOLDER = /CHANGE_ME/i;

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),

    PUBLIC_URL: z.url(),
    CORS_ORIGINS: z.string().min(1),

    JWT_ACCESS_SECRET: z.string().min(32),
    IP_HASH_SALT: z.string().min(16),
    ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),

    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    COOKIE_SECURE: bool.optional(),
    COOKIE_DOMAIN: z.string().optional(),

    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().default(587),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    MAIL_FROM: z.string().min(3).default('SPARK <no-reply@localhost>'),
    URGENT_EMAIL: z.email().default('astreinte@localhost.invalid'),

    RATE_LIMIT_ENABLED: bool.default(true),
    // Plafonds par fenêtre (voir middlewares/rateLimit.ts). Surchargeables pour les tests.
    RL_GLOBAL_PER_MIN: z.coerce.number().int().min(1).default(300),
    RL_LOGIN_FAILS_PER_15MIN_IP: z.coerce.number().int().min(1).default(30),
    RL_LOGIN_FAILS_PER_15MIN_ACCOUNT: z.coerce.number().int().min(1).default(5),
    RL_REGISTER_PER_15MIN_IP: z.coerce.number().int().min(1).default(30),
    RL_EMAIL_FLOW_PER_HOUR: z.coerce.number().int().min(1).default(5),
    RL_CONTACT_PER_HOUR_IP: z.coerce.number().int().min(1).default(10),
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV === 'production') {
      const add = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
      if (PLACEHOLDER.test(v.JWT_ACCESS_SECRET)) add('JWT_ACCESS_SECRET', 'placeholder interdit en production');
      if (PLACEHOLDER.test(v.IP_HASH_SALT)) add('IP_HASH_SALT', 'placeholder interdit en production');
      if (PLACEHOLDER.test(v.DATABASE_URL)) add('DATABASE_URL', 'placeholder interdit en production');
      if (v.COOKIE_SECURE === false) add('COOKIE_SECURE', 'doit être true en production');
      if (!v.SMTP_HOST) add('SMTP_HOST', 'requis en production');
      if (v.RATE_LIMIT_ENABLED === false) add('RATE_LIMIT_ENABLED', 'ne peut pas être désactivé en production');
      if (v.CORS_ORIGINS.includes('*')) add('CORS_ORIGINS', 'joker interdit');
      if (!v.PUBLIC_URL.startsWith('https://')) add('PUBLIC_URL', 'https requis en production');
    }
  });

export type Config = Omit<z.infer<typeof schema>, 'COOKIE_SECURE'> & {
  COOKIE_SECURE: boolean;
  corsOrigins: string[];
  isProd: boolean;
};

/** Valide l'environnement au démarrage : échec explicite plutôt que valeurs par défaut dangereuses. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Configuration invalide :\n${lines.join('\n')}`);
  }
  const v = parsed.data;
  return {
    ...v,
    COOKIE_SECURE: v.COOKIE_SECURE ?? v.NODE_ENV === 'production',
    corsOrigins: v.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    isProd: v.NODE_ENV === 'production',
  };
}
