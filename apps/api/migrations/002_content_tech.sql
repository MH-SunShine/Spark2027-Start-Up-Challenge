-- 002 : contenu de l'événement, contact, technique (sessions, jetons, emails, audit)
CREATE TYPE org_kind AS ENUM ('PARTNER','SPONSOR');
CREATE TYPE email_status AS ENUM ('QUEUED','SENT','FAILED');

CREATE TABLE event_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name                   varchar(80)  NOT NULL DEFAULT 'SPARK',
  tagline                varchar(200),
  description            text,
  start_at               timestamptz  NOT NULL,
  end_at                 timestamptz  NOT NULL CHECK (end_at > start_at),
  registration_opens_at  timestamptz,
  registration_closes_at timestamptz,
  venue                  varchar(160),
  max_team_size          smallint     NOT NULL DEFAULT 5
);

CREATE TABLE event_days (
  id          serial PRIMARY KEY,
  day_number  smallint NOT NULL CHECK (day_number BETWEEN 1 AND 3),
  event_date  date NOT NULL,
  title       varchar(100) NOT NULL,
  description varchar(400),
  icon        varchar(40),
  CONSTRAINT event_days_number_key UNIQUE (day_number)
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day_id       int NOT NULL REFERENCES event_days(id) ON DELETE CASCADE,
  title        varchar(140) NOT NULL,
  description  text,
  type         varchar(20) NOT NULL DEFAULT 'talk',
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL CHECK (ends_at > starts_at),
  location     varchar(100),
  speaker_name varchar(100),
  is_published boolean NOT NULL DEFAULT true
);
CREATE INDEX idx_sessions_day_time ON sessions (day_id, starts_at);

CREATE TABLE organizations (
  id          serial PRIMARY KEY,
  kind        org_kind NOT NULL,
  name        varchar(100) NOT NULL,
  tier        varchar(20),
  logo_url    text NOT NULL,
  website_url text,
  sort_order  int NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true
);

CREATE TABLE faqs (
  id           serial PRIMARY KEY,
  category     varchar(40),
  question     varchar(200) NOT NULL,
  answer       text NOT NULL,
  sort_order   int NOT NULL DEFAULT 0,
  is_published boolean NOT NULL DEFAULT true
);

CREATE TABLE social_links (
  id         serial PRIMARY KEY,
  platform   varchar(30) NOT NULL,
  label      varchar(60) NOT NULL,
  url        text NOT NULL CHECK (url ~* '^https?://'),
  placement  varchar(10) NOT NULL DEFAULT 'both' CHECK (placement IN ('footer','tree','both')),
  sort_order int NOT NULL DEFAULT 0,
  is_active  boolean NOT NULL DEFAULT true
);

CREATE TABLE contact_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       varchar(100) NOT NULL,
  email      citext NOT NULL,
  subject    varchar(150) NOT NULL,
  message    text NOT NULL CHECK (char_length(message) <= 5000),
  is_urgent  boolean NOT NULL DEFAULT false,
  status     varchar(12) NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','IN_PROGRESS','DONE')),
  ip_hash    text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_contact_status ON contact_messages (status, is_urgent DESC, created_at DESC);

CREATE TABLE short_links (
  slug       varchar(40) PRIMARY KEY,
  target_url text NOT NULL CHECK (target_url ~* '^https?://'),
  label      varchar(80),
  scans      bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE game_scores (
  id          bigserial PRIMARY KEY,
  game_key    varchar(30) NOT NULL,
  player_name varchar(40) NOT NULL,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  score       int NOT NULL CHECK (score >= 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_scores_rank ON game_scores (game_key, score DESC);

-- Sessions d'authentification : seul le hachage SHA-256 du jeton est stocké.
CREATE TABLE refresh_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  family_id  uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  user_agent varchar(255),
  ip_hash    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refresh_tokens_hash_key UNIQUE (token_hash)
);
CREATE INDEX idx_refresh_user_active ON refresh_tokens (user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_refresh_family ON refresh_tokens (family_id);
CREATE INDEX idx_refresh_expiry ON refresh_tokens (expires_at);

CREATE TABLE one_time_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    varchar(20) NOT NULL CHECK (purpose IN ('VERIFY_EMAIL','RESET_PASSWORD')),
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT one_time_tokens_hash_key UNIQUE (token_hash)
);
CREATE INDEX idx_ott_user_purpose ON one_time_tokens (user_id, purpose) WHERE used_at IS NULL;

-- Boîte d'envoi transactionnelle : le payload (qui contient des liens à jeton) est effacé après envoi.
CREATE TABLE email_outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email        citext NOT NULL,
  template        varchar(40) NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}',
  status          email_status NOT NULL DEFAULT 'QUEUED',
  attempts        smallint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  error           varchar(300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX idx_outbox_due ON email_outbox (next_attempt_at) WHERE status = 'QUEUED';

CREATE TABLE audit_logs (
  id         bigserial PRIMARY KEY,
  actor_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  action     varchar(50) NOT NULL,
  entity     varchar(40),
  entity_id  text,
  meta       jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_entity ON audit_logs (entity, entity_id);
