import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../src/lib/passwords';
import { hashIp, randomToken, sha256 } from '../src/lib/crypto';
import { renderEmail } from '../src/modules/mail/templates';
import { registerSchema } from '../src/modules/auth/auth.schema';
import { payload } from './helpers';

describe('politique de mot de passe', () => {
  it.each([
    ['court', 'Ab1!xyz', /10 caractères/],
    ['trop long', 'a1B!'.repeat(40), /Au plus/],
    ['courant', 'password123', /courant/],
    ['répétitif', 'aaaaaaaaaaaa', /répétitif/],
    ['peu varié', 'abababababab', /varié/],
  ])('refuse un mot de passe %s', (_n, pw, msg) => {
    expect(checkPasswordPolicy(pw)).toMatch(msg);
  });
  it('refuse un mot de passe contenant le nom d\'utilisateur ou l\'email', () => {
    expect(checkPasswordPolicy('xxmehdi.dev-2027xx', { username: 'mehdi.dev' })).toMatch(/nom d'utilisateur/);
    expect(checkPasswordPolicy('contact-jeanlouis-1', { email: 'jeanlouis@example.com' })).toMatch(/email/);
  });
  it('accepte une phrase de passe robuste', () => {
    expect(checkPasswordPolicy('correct horse battery staple')).toBeNull();
  });
});

describe('hachage Argon2id', () => {
  it('produit un hachage argon2id salé et vérifiable', async () => {
    const [a, b] = await Promise.all([hashPassword('Str0ng-Passphrase!'), hashPassword('Str0ng-Passphrase!')]);
    expect(a).toMatch(/^\$argon2id\$/);
    expect(a).not.toBe(b); // sel aléatoire
    expect(await verifyPassword(a, 'Str0ng-Passphrase!')).toBe(true);
    expect(await verifyPassword(a, 'autre-mot-de-passe')).toBe(false);
  });
  it('ne lève pas sur un hachage corrompu', async () => {
    expect(await verifyPassword('pas-un-hash', 'x')).toBe(false);
  });
});

describe('crypto utilitaires', () => {
  it('génère des jetons uniques de 256 bits et hache de façon déterministe', () => {
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(t);
    expect(sha256('a')).toBe(sha256('a'));
  });
  it("hache l'IP avec sel et ne la restitue pas", () => {
    const h = hashIp('203.0.113.7', 'sel-de-test-0123456789');
    expect(h).not.toContain('203.0.113.7');
    expect(h).not.toBe(hashIp('203.0.113.7', 'autre-sel-0123456789'));
    expect(hashIp(undefined, 'sel')).toBeNull();
  });
});

describe('gabarits email', () => {
  const cfg = { PUBLIC_URL: 'https://spark.example' };
  it('place le jeton dans le fragment (#) et pas dans la query string', () => {
    const m = renderEmail('verify-email', { fullName: 'Amine', token: 'abc_DEF-123' }, cfg);
    expect(m.text).toContain('https://spark.example/verify-email#token=abc_DEF-123');
    expect(m.html).not.toMatch(/\?token=/);
  });
  it('échappe le HTML injecté par un utilisateur', () => {
    const m = renderEmail('team-invitation', { token: 't', teamName: '<script>alert(1)</script>', inviterName: '"><img src=x onerror=1>' }, cfg);
    expect(m.html).not.toContain('<script>');
    expect(m.html).not.toContain('<img src=x');
    expect(m.html).toContain('&lt;script&gt;');
  });
  it("neutralise l'injection d'en-têtes dans le sujet", () => {
    const m = renderEmail('urgent-alert', { name: 'x', email: 'a@b.c', subject: 'Bonjour\r\nBcc: evil@x.com', message: 'm' }, cfg);
    expect(m.subject).not.toMatch(/[\r\n]/);
  });
});

describe('schéma d’inscription', () => {
  it('normalise email, username et téléphone', () => {
    const r = registerSchema.parse(payload('NO_IDEA', { email: '  Foo@Example.TEST ', username: 'FooBar', phone: '+213 55-000.00 01' }));
    expect(r.email).toBe('foo@example.test');
    expect(r.username).toBe('foobar');
    expect(r.phone).toBe('+213550000001');
  });
  it('rejette un champ inconnu (mass assignment)', () => {
    expect(registerSchema.safeParse(payload('NO_IDEA', { role: 'ADMIN' })).success).toBe(false);
    expect(registerSchema.safeParse(payload('NO_IDEA', { isActive: true })).success).toBe(false);
  });
  it('rejette un nom d’utilisateur réservé, un mot de passe contenant l’identifiant, un téléphone invalide', () => {
    expect(registerSchema.safeParse(payload('NO_IDEA', { username: 'admin' })).success).toBe(false);
    expect(registerSchema.safeParse(payload('NO_IDEA', { username: 'mehdi', password: 'xx-mehdi-xx-1234' })).success).toBe(false);
    expect(registerSchema.safeParse(payload('NO_IDEA', { phone: '0550123456' })).success).toBe(false);
  });
  it('exige le règlement accepté et au moins une compétence pour NO_IDEA', () => {
    expect(registerSchema.safeParse(payload('NO_IDEA', { acceptRules: false })).success).toBe(false);
    expect(registerSchema.safeParse(payload('NO_IDEA', { skills: [] })).success).toBe(false);
  });
  it("borne la taille d'équipe (1 à 5) et le nombre d'invités", () => {
    const team = (size: number, emails: string[]) => payload('HAS_TEAM', { team: { name: 'Les Fusées', size, memberEmails: emails } });
    expect(registerSchema.safeParse(team(0, [])).success).toBe(false);
    expect(registerSchema.safeParse(team(6, [])).success).toBe(false);
    expect(registerSchema.safeParse(team(5, ['a@x.io', 'b@x.io', 'c@x.io', 'd@x.io'])).success).toBe(true);
    expect(registerSchema.safeParse(team(2, ['a@x.io', 'b@x.io'])).success).toBe(false);
  });
  it('rejette les compétences en double', () => {
    expect(registerSchema.safeParse(payload('NO_IDEA', { skills: [{ skillId: 1 }, { skillId: 1 }] })).success).toBe(false);
  });
});

describe('configuration', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@db/x', PUBLIC_URL: 'https://x.example', CORS_ORIGINS: 'https://x.example',
    JWT_ACCESS_SECRET: 'a'.repeat(40), IP_HASH_SALT: 'b'.repeat(20),
  };
  it('échoue explicitement si un secret manque ou est trop court', () => {
    expect(() => loadConfig({ ...base, JWT_ACCESS_SECRET: 'court' } as NodeJS.ProcessEnv)).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadConfig({ ...base, DATABASE_URL: undefined } as unknown as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
  });
  it('refuse en production : placeholder, cookies non sécurisés, joker CORS, rate limit coupé, http', () => {
    const prod = { ...base, NODE_ENV: 'production', SMTP_HOST: 'smtp.x.example' };
    expect(() => loadConfig({ ...prod, JWT_ACCESS_SECRET: 'CHANGE_ME' + 'a'.repeat(30) } as NodeJS.ProcessEnv)).toThrow(/placeholder/);
    expect(() => loadConfig({ ...prod, COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv)).toThrow(/COOKIE_SECURE/);
    expect(() => loadConfig({ ...prod, CORS_ORIGINS: '*' } as NodeJS.ProcessEnv)).toThrow(/joker/);
    expect(() => loadConfig({ ...prod, RATE_LIMIT_ENABLED: 'false' } as NodeJS.ProcessEnv)).toThrow(/RATE_LIMIT/);
    expect(() => loadConfig({ ...prod, PUBLIC_URL: 'http://x.example' } as NodeJS.ProcessEnv)).toThrow(/https/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/SMTP_HOST/);
    expect(loadConfig(prod as NodeJS.ProcessEnv).COOKIE_SECURE).toBe(true);
  });
});
