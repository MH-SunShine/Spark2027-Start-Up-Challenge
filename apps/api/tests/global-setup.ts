import { createDb } from '../src/db/pool';
import { migrate } from '../src/db/migrate';

/** Repart d'un schéma vide et applique les vraies migrations : les tests exercent le SQL de production. */
export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL manquant (ex. postgresql://user:pass@localhost:5432/spark_test)');
  const dbName = new URL(url).pathname.replace(/^\//, '');
  // Garde-fou : on détruit le schéma, donc uniquement sur une base dont le nom finit par _test.
  if (!/_test$/.test(dbName)) throw new Error(`Refus : la base « ${dbName} » n'est pas une base de test (_test).`);

  const db = createDb({ DATABASE_URL: url, DB_POOL_MAX: 2 });
  try {
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    await migrate(db);
  } finally {
    await db.close();
  }
}
