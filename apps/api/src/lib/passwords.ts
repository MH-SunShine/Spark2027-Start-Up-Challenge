import argon2 from 'argon2';

// Paramètres OWASP pour Argon2id : 19 Mio, 2 itérations, 1 thread.
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128; // borne le coût CPU/mémoire d'un hachage

const COMMON = new Set([
  'password', 'password1', 'password123', '1234567890', '12345678910', 'qwertyuiop', 'azertyuiop',
  'azerty123', 'azerty1234', 'qwerty123', 'qwerty1234', 'iloveyou12', 'motdepasse', 'motdepasse1',
  'administrator', 'welcome123', 'abcdefghij', '0123456789', '1q2w3e4r5t', 'sparkspark', 'spark2027',
  'sparkustoieee', 'ieeeustomb', 'startup2027', 'letmein1234',
]);

/** Retourne un message d'erreur lisible, ou null si le mot de passe est acceptable. */
export function checkPasswordPolicy(password: string, ctx: { username?: string; email?: string } = {}): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Au moins ${MIN_PASSWORD_LENGTH} caractères.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Au plus ${MAX_PASSWORD_LENGTH} caractères.`;
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return 'Mot de passe trop courant.';
  if (/^(.)\1+$/.test(password)) return 'Mot de passe trop répétitif.';
  if (new Set(password).size < 5) return 'Mot de passe trop peu varié.';
  if (ctx.username && lower.includes(ctx.username.toLowerCase())) return "Ne doit pas contenir le nom d'utilisateur.";
  const local = ctx.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return "Ne doit pas contenir votre adresse email.";
  return null;
}

export const hashPassword = (password: string): Promise<string> => argon2.hash(password, OPTIONS);

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;
/**
 * Vérification factice pour égaliser le temps de réponse quand le compte n'existe pas
 * (évite de révéler l'existence d'un email par mesure de temps).
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('spark-dummy-password-never-used');
  await verifyPassword(await dummyHash, password);
}
