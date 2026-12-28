import { z } from 'zod';
import { checkPasswordPolicy, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './passwords';

// Briques de validation partagées (inscription, profil, équipes). Tout est borné (longueurs, tailles de listes).

export const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email());

const RESERVED_USERNAMES = new Set(['admin', 'administrator', 'root', 'spark', 'support', 'staff', 'ieee', 'ieeeusto', 'organizer', 'organizers', 'moderator', 'system', 'api', 'null', 'undefined']);
export const usernameField = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.]{3,30}$/, "3 à 30 caractères : lettres minuscules, chiffres, « _ » et « . ».")
  .refine((v) => !RESERVED_USERNAMES.has(v), "Ce nom d'utilisateur est réservé.");

export const phoneField = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s().-]/g, ''))
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Format international attendu, ex. +213550000000.'));

export const fullNameField = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .regex(/^[\p{L}\p{M}][\p{L}\p{M}\p{N} .'’-]*$/u, 'Caractères non autorisés.');

export const passwordField = z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH);

/** Applique la politique de mot de passe en tenant compte de l'identité (nom d'utilisateur, email). */
export function withPasswordPolicy<T extends z.ZodType<{ password: string; username: string; email: string }>>(schema: T) {
  return schema.superRefine((v, ctx) => {
    const message = checkPasswordPolicy(v.password, { username: v.username, email: v.email });
    if (message) ctx.addIssue({ code: 'custom', path: ['password'], message });
  });
}

export const slugField = z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/, 'Identifiant invalide.');

export const teamNameField = z.string().trim().min(3).max(60).regex(/^[\p{L}\p{N}][\p{L}\p{N} _.'’&-]*$/u, 'Caractères non autorisés.');

const uniq = <T>(items: T[], key: (t: T) => string | number) => new Set(items.map(key)).size === items.length;

export const skillList = z
  .array(z.strictObject({ skillId: z.number().int().positive(), level: z.number().int().min(1).max(5).default(3) }))
  .max(15)
  .refine((a) => uniq(a, (s) => s.skillId), 'Compétences en double.');

export const neededSkillList = z
  .array(z.strictObject({ skillId: z.number().int().positive(), importance: z.number().int().min(1).max(5).default(3) }))
  .max(8)
  .refine((a) => uniq(a, (s) => s.skillId), 'Compétences en double.');

export const interestList = z
  .array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/, 'Centre d’intérêt invalide.'))
  .max(10)
  .refine((a) => new Set(a).size === a.length, 'Doublons interdits.');

export const LINK_KINDS = ['github', 'linkedin', 'portfolio', 'behance', 'other'] as const;
export const linkList = z
  .array(
    z.strictObject({
      kind: z.enum(LINK_KINDS),
      url: z
        .string()
        .trim()
        .max(2048)
        .refine((u) => {
          try {
            const p = new URL(u);
            return p.protocol === 'https:' || p.protocol === 'http:';
          } catch {
            return false;
          }
        }, 'URL http(s) valide requise.'),
    }),
  )
  .max(LINK_KINDS.length)
  .refine((a) => uniq(a, (l) => l.kind), 'Un seul lien par type.');

export const memberEmailList = z
  .array(emailField)
  .max(4)
  .refine((a) => new Set(a).size === a.length, 'Adresses en double.');
