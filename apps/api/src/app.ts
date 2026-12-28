import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { AppContext } from './context';
import { errorHandler, notFoundHandler } from './middlewares/error';
import { createLimiters } from './middlewares/rateLimit';
import { adminRouter } from './modules/admin/admin.routes';
import { authRouter } from './modules/auth/auth.routes';
import { contactRouter } from './modules/contact/contact.routes';
import { contentRouter } from './modules/content/content.routes';
import { teamsRouter } from './modules/teams/teams.routes';
import { usersRouter } from './modules/users/users.routes';

const REQUEST_ID = /^[\w-]{8,64}$/;

export function createApp(ctx: AppContext): Express {
  const { config, logger } = ctx;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY); // nombre de proxys de confiance (Caddy/Cloudflare), jamais « true »

  app.use(
    pinoHttp({
      logger,
      // On n'accepte un X-Request-Id entrant que s'il est inoffensif (pas d'injection dans les logs).
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Request-Id'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // Sondes : hors limitation de débit, aucune information interne exposée.
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/health/ready', async (_req, res) => {
    try {
      await ctx.db.query('SELECT 1');
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  const limits = createLimiters(config);
  const api = express.Router();
  api.use(limits.global);
  api.use('/auth', authRouter(ctx, limits));
  api.use('/admin', adminRouter(ctx));
  api.use(contentRouter(ctx));
  api.use(contactRouter(ctx, limits));
  api.use(usersRouter(ctx, limits));
  api.use(teamsRouter(ctx, limits));
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
