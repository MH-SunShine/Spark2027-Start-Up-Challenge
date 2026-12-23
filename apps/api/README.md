# SPARK API — authentification et gestion des utilisateurs

Backend de SPARK – Start-Ups Challenge 2027 (IEEE USTO). Node 22, Express 5, TypeScript, PostgreSQL 16 (`pg` + migrations SQL).

## Démarrage

```bash
cp .env.example .env          # remplacer tous les CHANGE_ME (secrets >= 32 caractères)
npm install                   # depuis la racine du monorepo
npm run migrate -w apps/api   # applique migrations/*.sql (verrou advisory, checksum)
npm run seed -w apps/api      # compétences, événement, 3 jours ; admin si ADMIN_EMAIL/ADMIN_PASSWORD
npm run dev -w apps/api       # API
npm run worker -w apps/api    # worker d'envoi des e-mails (outbox) + purge horaire
```

Production : `npm run build` puis `npm start` et `npm run worker`. La configuration refuse de démarrer
avec des placeholders, `COOKIE_SECURE=false`, CORS `*`, un `PUBLIC_URL` non-https, sans `SMTP_HOST`
ou avec le rate limiting désactivé.

## Tests et contrôles

```bash
TEST_DATABASE_URL=postgres://…/spark_test npm test -w apps/api   # la base doit se terminer par _test
npm run typecheck -w apps/api
npm run lint -w apps/api
npm run audit:prod -w apps/api
```

Les tests s'exécutent contre un vrai PostgreSQL : le schéma `public` est recréé à chaque exécution.

## Contrat pour le frontend

- Préfixe `/api/v1`. Réponses `{ data }` ; erreurs `{ error: { code, message, details? } }`.
- Le jeton d'accès (15 min) est renvoyé dans le corps JSON : l'envoyer en `Authorization: Bearer …`, le garder en mémoire (pas de localStorage).
- Le refresh token est un cookie `spark_rt` httpOnly (Path `/api/v1/auth`). `POST /auth/refresh` et `/auth/logout` exigent l'en-tête `X-Requested-With: spark-web` et `credentials: 'include'`.
- Les liens e-mail portent le jeton dans le **fragment** : `/verify-email#token=…`, `/reset-password#token=…`, `/invitations/accept#token=…`. Lire `location.hash`, puis envoyer le jeton dans le corps d'un POST.
- Un 401 sur une route protégée → tenter un `/auth/refresh` une seule fois, puis rediriger vers la connexion.

## Endpoints

| Méthode | Route | Accès |
|---|---|---|
| POST | `/auth/register` (`mode`: HAS_TEAM / HAS_IDEA / NO_IDEA) | public |
| POST | `/auth/login`, `/auth/refresh`, `/auth/logout` | public (cookie + CSRF header pour refresh/logout) |
| POST | `/auth/logout-all` | connecté |
| POST | `/auth/verify-email`, `/auth/forgot-password`, `/auth/reset-password` | public |
| POST | `/auth/resend-verification` | connecté |
| GET, PATCH | `/me` | connecté |
| PUT | `/me/skills`, `/me/interests`, `/me/links` | connecté |
| POST | `/me/password` | connecté |
| DELETE | `/me` (mot de passe requis) | connecté |
| GET | `/participants/:username` | public (profils privés : 404) |
| POST | `/teams` ; GET `/teams/:slug` | connecté / public |
| POST | `/teams/:id/invitations` | chef d'équipe, e-mail vérifié |
| DELETE | `/teams/:id/members/:userId` | chef d'équipe ou soi-même |
| POST | `/invitations/accept` | connecté |
| GET | `/admin/users` | ORGANIZER, ADMIN |
| PATCH | `/admin/users/:id/role`, `/admin/users/:id/status` | ADMIN |
| GET | `/event`, `/skills` | public |
| POST | `/contact` | public |
| GET | `/health`, `/health/ready` | public (hors `/api/v1`) |

## Limites connues

- Rate limiting en mémoire : une seule instance. Pour plusieurs instances, brancher un store Redis.
- Pas de changement d'e-mail, pas d'`Idempotency-Key`, pas de document OpenAPI.
- Le 409 à l'inscription révèle qu'un e-mail ou un nom d'utilisateur existe (nécessaire à l'UX ; limité par le rate limiting, Turnstile prévu).
- Les horaires des sessions du seed sont provisoires.
