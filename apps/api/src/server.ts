import { createApp } from './app';
import { loadConfig } from './config/env';
import { createLogger } from './config/logger';
import { createDb } from './db/pool';

const config = loadConfig();
const logger = createLogger(config);
const db = createDb(config);
const app = createApp({ config, db, logger });

const server = app.listen(config.PORT, () => logger.info({ port: config.PORT, env: config.NODE_ENV }, 'api_listening'));
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 65_000; // > délai d'inactivité des proxys (Caddy/Cloudflare)

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'api_shutting_down');
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  logger.fatal({ err }, 'unhandled_rejection');
  process.exit(1); // le superviseur (Docker restart) relance un processus sain
});
