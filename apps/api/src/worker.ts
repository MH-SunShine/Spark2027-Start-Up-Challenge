import { loadConfig } from './config/env';
import { createLogger } from './config/logger';
import { createDb } from './db/pool';
import { createMailer, processOutbox } from './modules/mail/outbox';

const config = loadConfig();
const logger = createLogger(config);
const db = createDb(config);
const ctx = { config, db, logger };
const mailer = createMailer(config);

async function purge(): Promise<void> {
  await db.query(`DELETE FROM refresh_tokens WHERE expires_at < now() - interval '7 days'`);
  await db.query(`DELETE FROM one_time_tokens WHERE expires_at < now() - interval '7 days'`);
  await db.query(`DELETE FROM email_outbox WHERE status IN ('SENT','FAILED') AND created_at < now() - interval '30 days'`);
  await db.query(`UPDATE team_invitations SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < now()`);
}

let running = true;
async function loop(): Promise<void> {
  let lastPurge = 0;
  while (running) {
    try {
      const n = await processOutbox(ctx, mailer);
      if (Date.now() - lastPurge > 3_600_000) {
        await purge();
        lastPurge = Date.now();
      }
      if (n === 0) await new Promise((r) => setTimeout(r, 5_000)); // file vide : on attend
    } catch (err) {
      logger.error({ err }, 'worker_iteration_failed');
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  await db.close();
}

const stop = () => {
  running = false;
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
void loop();
