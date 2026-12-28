export type ErrorDetails = Record<string, unknown> | Array<Record<string, unknown>>;

/** Erreur « attendue » : son message est sûr à renvoyer au client. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: ErrorDetails,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (code: string, message: string, details?: ErrorDetails) => new AppError(400, code, message, details);
export const unauthorized = (code = 'UNAUTHENTICATED', message = 'Authentification requise.') => new AppError(401, code, message);
export const forbidden = (message = 'Accès refusé.') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (message = 'Ressource introuvable.') => new AppError(404, 'NOT_FOUND', message);
export const conflict = (code: string, message: string) => new AppError(409, code, message);
export const unprocessable = (code: string, message: string, details?: ErrorDetails) => new AppError(422, code, message, details);
