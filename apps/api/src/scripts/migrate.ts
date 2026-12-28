import { createDb } from '../db/pool';
import { migrate } from '../db/migrate';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL manquant');
  const db = createDb({ DATABASE_URL: url, DB_POOL_MAX: 2 });
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Migrations appliquées : ${applied.join(', ')}` : 'Base à jour.');
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
