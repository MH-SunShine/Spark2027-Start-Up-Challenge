import { AppError, conflict, unprocessable } from './errors';

interface PgError extends Error {
  code?: string;
  constraint?: string;
}

const UNIQUE: Record<string, [string, string]> = {
  users_email_key: ['EMAIL_TAKEN', 'Cette adresse email est déjà utilisée.'],
  users_username_key: ['USERNAME_TAKEN', "Ce nom d'utilisateur est déjà pris."],
  teams_name_key: ['TEAM_NAME_TAKEN', "Ce nom d'équipe est déjà pris."],
  teams_slug_key: ['TEAM_NAME_TAKEN', "Ce nom d'équipe est déjà pris."],
  team_members_user_id_key: ['ALREADY_IN_TEAM', 'Vous faites déjà partie d’une équipe.'],
  uq_invite_pending: ['INVITATION_EXISTS', 'Une invitation est déjà en attente pour cette adresse.'],
  profile_links_user_kind_key: ['DUPLICATE_LINK', 'Un seul lien par type est autorisé.'],
};

/** Traduit les erreurs PostgreSQL « métier » en erreurs HTTP propres ; null si inconnue. */
export function mapDbError(err: unknown): AppError | null {
  const e = err as PgError;
  switch (e?.code) {
    case '23505': {
      const hit = e.constraint ? UNIQUE[e.constraint] : undefined;
      return hit ? conflict(hit[0], hit[1]) : conflict('CONFLICT', 'Conflit avec une ressource existante.');
    }
    case '23503':
      return /skill/.test(e.constraint ?? '')
        ? unprocessable('UNKNOWN_SKILL', 'Une compétence indiquée est inconnue.')
        : unprocessable('INVALID_REFERENCE', 'Référence invalide.');
    case '23514':
      return unprocessable('CONSTRAINT_VIOLATION', 'Les données ne respectent pas les règles de validation.');
    case 'SP001':
      return conflict('TEAM_FULL', 'Cette équipe est complète.');
    case '57014':
      return new AppError(503, 'DB_TIMEOUT', 'Service temporairement indisponible.');
    default:
      return null;
  }
}
