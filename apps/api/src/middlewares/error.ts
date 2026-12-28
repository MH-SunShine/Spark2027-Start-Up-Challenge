import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../lib/errors';
import { mapDbError } from '../lib/dbErrors';

export function errorBody(code: string, message: string, requestId: unknown, details?: unknown) {
  return { error: { code, message, ...(details ? { details } : {}), requestId: typeof requestId === 'string' ? requestId : undefined } };
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json(errorBody('NOT_FOUND', 'Route introuvable.', req.id));
};

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    if (res.headersSent) return;
    const requestId = req.id;

    if (err instanceof AppError) {
      res.status(err.status).json(errorBody(err.code, err.message, requestId, err.details));
      return;
    }
    const known = mapDbError(err);
    if (known) {
      res.status(known.status).json(errorBody(known.code, known.message, requestId));
      return;
    }
    // Erreurs de body-parser : JSON mal formé, corps trop gros, charset non géré…
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json(errorBody('INVALID_JSON', 'Corps de requête JSON invalide.', requestId));
      return;
    }
    if (e?.type === 'entity.too.large') {
      res.status(413).json(errorBody('PAYLOAD_TOO_LARGE', 'Corps de requête trop volumineux.', requestId));
      return;
    }
    if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) {
      res.status(e.status).json(errorBody('BAD_REQUEST', 'Requête invalide.', requestId));
      return;
    }
    // Erreur inattendue : détail uniquement dans les journaux, jamais dans la réponse.
    logger.error({ err, requestId, path: req.path }, 'unhandled_error');
    res.status(500).json(errorBody('INTERNAL_ERROR', 'Une erreur interne est survenue.', requestId));
  };
}
