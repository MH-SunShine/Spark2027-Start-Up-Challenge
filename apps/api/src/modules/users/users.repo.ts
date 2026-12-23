import type { Queryable } from '../../db/pool';
import type { Role } from '../../context';

export interface UserRow {
  id: string;
  full_name: string;
  username: string;
  email: string;
  phone: string | null;
  password_hash: string;
  role: Role;
  registration_mode: 'HAS_TEAM' | 'HAS_IDEA' | 'NO_IDEA' | null;
  bio: string | null;
  university: string | null;
  study_level: string | null;
  is_profile_public: boolean;
  email_verified_at: Date | null;
  is_active: boolean;
  created_at: Date;
}

export const USER_COLUMNS = `id, full_name, username, email, phone, password_hash, role, registration_mode, bio, university,
  study_level, is_profile_public, email_verified_at, is_active, created_at`;

/** Représentation « soi-même » : ne contient jamais password_hash. */
export function toSelfDto(u: UserRow) {
  return {
    id: u.id,
    fullName: u.full_name,
    username: u.username,
    email: u.email,
    phone: u.phone,
    role: u.role,
    registrationMode: u.registration_mode,
    bio: u.bio,
    university: u.university,
    studyLevel: u.study_level,
    isProfilePublic: u.is_profile_public,
    emailVerified: u.email_verified_at !== null,
    createdAt: u.created_at,
  };
}

export async function findUserById(q: Queryable, id: string): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function findUserByEmail(q: Queryable, email: string): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [email]);
  return rows[0] ?? null;
}

export async function replaceSkills(q: Queryable, userId: string, skills: { skillId: number; level: number }[]): Promise<void> {
  await q.query(`DELETE FROM user_skills WHERE user_id = $1`, [userId]);
  if (skills.length === 0) return;
  await q.query(`INSERT INTO user_skills (user_id, skill_id, level) SELECT $1, s, l FROM unnest($2::int[], $3::int[]) AS t(s, l)`, [
    userId,
    skills.map((s) => s.skillId),
    skills.map((s) => s.level),
  ]);
}

export async function replaceInterests(q: Queryable, userId: string, interests: string[]): Promise<void> {
  await q.query(`DELETE FROM user_interests WHERE user_id = $1`, [userId]);
  if (interests.length === 0) return;
  await q.query(`INSERT INTO user_interests (user_id, theme) SELECT $1, unnest($2::text[])`, [userId, interests]);
}

export async function replaceLinks(q: Queryable, userId: string, links: { kind: string; url: string }[]): Promise<void> {
  await q.query(`DELETE FROM profile_links WHERE user_id = $1`, [userId]);
  if (links.length === 0) return;
  await q.query(`INSERT INTO profile_links (user_id, kind, url) SELECT $1, k, u FROM unnest($2::text[], $3::text[]) AS t(k, u)`, [
    userId,
    links.map((l) => l.kind),
    links.map((l) => l.url),
  ]);
}
