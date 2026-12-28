import { createHash, randomBytes, randomInt } from 'node:crypto';

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Jeton opaque à forte entropie (256 bits), encodé en base64url. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** IP hachée avec sel : permet la corrélation d'abus sans stocker l'adresse en clair. */
export const hashIp = (ip: string | undefined, salt: string): string | null =>
  ip ? createHash('sha256').update(`${salt}:${ip}`).digest('hex') : null;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans I, O, 0, 1 (lisibilité)
export const randomCode = (length = 8): string =>
  Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
