import { createDb, type Db } from '../db/pool';
import { checkPasswordPolicy, hashPassword } from '../lib/passwords';

const SKILLS: Record<string, string[]> = {
  dev: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Python', 'Java', 'C++', 'PHP', 'Flutter', 'Mobile (Android/iOS)', 'SQL', 'API REST'],
  data: ['Data analysis', 'Machine Learning', 'Deep Learning', 'Data visualization', 'Big Data'],
  infra: ['DevOps', 'Docker', 'Linux', 'Cloud', 'Cybersecurity', 'Networking', 'IoT', 'Embedded systems'],
  design: ['UI/UX design', 'Figma', 'Graphic design', 'Video editing', 'Branding'],
  business: ['Entrepreneurship', 'Marketing', 'Business model', 'Finance', 'Project management', 'Pitching', 'Market research', 'Product management'],
  soft: ['Leadership', 'Communication', 'Teamwork', 'Public speaking'],
};

export async function seedReferenceData(db: Db): Promise<void> {
  for (const [category, names] of Object.entries(SKILLS)) {
    await db.query(`INSERT INTO skills (name, category) SELECT n, $1 FROM unnest($2::text[]) AS n ON CONFLICT (name) DO NOTHING`, [category, names]);
  }
  // Dates : 19–21 janvier 2027 (brief). Les HEURES sont des valeurs provisoires à confirmer par les organisateurs.
  await db.query(
    `INSERT INTO event_settings (id, name, tagline, description, start_at, end_at)
     VALUES (1, 'SPARK – Start-Ups Challenge 2027', 'Three days. One spark. Your startup.',
             'An open door to the IEEE world. Innovate. Collaborate. Transform.',
             '2027-01-19T00:00:00+01:00', '2027-01-21T23:59:00+01:00')
     ON CONFLICT (id) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO event_days (day_number, event_date, title, description, icon) VALUES
       (1, '2027-01-19', 'SPARK',  'Learn, get inspired, find your team.', 'spark'),
       (2, '2027-01-20', 'SPRINT', 'Build the prototype, pitch to the jury.', 'sprint'),
       (3, '2027-01-21', 'SHINE',  'Celebrate and announce the winners.', 'shine')
     ON CONFLICT (day_number) DO NOTHING`,
  );
}

/** Crée l'administrateur initial depuis ADMIN_EMAIL / ADMIN_PASSWORD ; ne touche jamais à un compte existant. */
export async function seedAdmin(db: Db, email: string, password: string): Promise<'created' | 'exists'> {
  const policy = checkPasswordPolicy(password, { username: 'spark.admin', email });
  if (policy) throw new Error(`ADMIN_PASSWORD refusé : ${policy}`);
  const hash = await hashPassword(password);
  const res = await db.query(
    `INSERT INTO users (full_name, username, email, password_hash, role, email_verified_at)
     VALUES ('Administrateur SPARK', 'spark.admin', $1, $2, 'ADMIN', now()) ON CONFLICT DO NOTHING`,
    [email.toLowerCase(), hash],
  );
  return res.rowCount === 1 ? 'created' : 'exists';
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL manquant');
  const db = createDb({ DATABASE_URL: url, DB_POOL_MAX: 2 });
  try {
    await seedReferenceData(db);
    console.log('Données de référence insérées (compétences, événement, 3 jours).');
    const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
    if (ADMIN_EMAIL && ADMIN_PASSWORD) {
      console.log(`Administrateur : ${await seedAdmin(db, ADMIN_EMAIL, ADMIN_PASSWORD)}`);
    } else {
      console.log('ADMIN_EMAIL / ADMIN_PASSWORD non fournis : aucun administrateur créé.');
    }
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
