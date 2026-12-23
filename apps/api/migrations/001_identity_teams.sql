-- 001 : identité, compétences, équipes, idées, recommandations
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Rôles = badges de l'identité visuelle (Teams, Mentors, Jury, Volunteers, Sponsors) + staff
CREATE TYPE user_role AS ENUM ('PARTICIPANT','MENTOR','JURY','VOLUNTEER','SPONSOR','ORGANIZER','ADMIN');
CREATE TYPE registration_mode AS ENUM ('HAS_TEAM','HAS_IDEA','NO_IDEA');
CREATE TYPE team_member_role AS ENUM ('LEADER','MEMBER');
CREATE TYPE request_status AS ENUM ('PENDING','ACCEPTED','REJECTED','CANCELLED','EXPIRED');
CREATE TYPE idea_status AS ENUM ('DRAFT','PUBLISHED','ARCHIVED');
CREATE TYPE reco_kind AS ENUM ('TEAMMATES_FOR_IDEA','IDEAS_FOR_USER','TEAMS_FOR_USER');

CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name         varchar(120) NOT NULL,
  username          citext       NOT NULL,
  email             citext       NOT NULL,
  phone             varchar(20),
  password_hash     text         NOT NULL,
  role              user_role    NOT NULL DEFAULT 'PARTICIPANT',
  registration_mode registration_mode,
  bio               varchar(500),
  university        varchar(120),
  study_level       varchar(40),
  is_profile_public boolean      NOT NULL DEFAULT true,
  email_verified_at timestamptz,
  is_active         boolean      NOT NULL DEFAULT true,
  last_login_at     timestamptz,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT users_username_key UNIQUE (username),
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_username_format CHECK (username ~ '^[a-z0-9_.]{3,30}$'),
  CONSTRAINT users_phone_format CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{7,14}$')
);
CREATE TRIGGER trg_users_upd BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX idx_users_mode ON users (registration_mode) WHERE is_active;
CREATE INDEX idx_users_name_trgm ON users USING gin (full_name gin_trgm_ops);

CREATE TABLE profile_links (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    varchar(20) NOT NULL CHECK (kind IN ('github','linkedin','portfolio','behance','other')),
  url     text NOT NULL CHECK (url ~* '^https?://' AND length(url) <= 2048),
  CONSTRAINT profile_links_user_kind_key UNIQUE (user_id, kind)
);

CREATE TABLE skills (
  id       serial PRIMARY KEY,
  name     citext NOT NULL,
  category varchar(40) NOT NULL,
  CONSTRAINT skills_name_key UNIQUE (name)
);

CREATE TABLE user_skills (
  user_id  uuid     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  skill_id int      NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  level    smallint NOT NULL DEFAULT 3 CHECK (level BETWEEN 1 AND 5),
  PRIMARY KEY (user_id, skill_id)
);
CREATE INDEX idx_user_skills_skill ON user_skills (skill_id);

CREATE TABLE user_interests (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  theme   varchar(40) NOT NULL,
  PRIMARY KEY (user_id, theme)
);

CREATE TABLE teams (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        citext      NOT NULL,
  slug        varchar(80) NOT NULL,
  join_code   char(8)     NOT NULL,
  leader_id   uuid        NOT NULL REFERENCES users(id),
  description varchar(500),
  max_size    smallint    NOT NULL DEFAULT 5 CHECK (max_size BETWEEN 1 AND 5),
  is_open     boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT teams_name_key UNIQUE (name),
  CONSTRAINT teams_slug_key UNIQUE (slug),
  CONSTRAINT teams_join_code_key UNIQUE (join_code),
  CONSTRAINT teams_name_len CHECK (char_length(name) BETWEEN 3 AND 60)
);
CREATE TRIGGER trg_teams_upd BEFORE UPDATE ON teams FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE team_members (
  team_id   uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      team_member_role NOT NULL DEFAULT 'MEMBER',
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id),
  CONSTRAINT team_members_user_id_key UNIQUE (user_id)   -- une seule équipe par personne
);

-- Taille maximale garantie par la base. Le verrou sur la ligne teams sérialise les ajouts
-- concurrents : deux INSERT simultanés ne peuvent pas dépasser max_size.
CREATE FUNCTION check_team_size() RETURNS trigger AS $$
DECLARE n int; m smallint;
BEGIN
  SELECT max_size INTO m FROM teams WHERE id = NEW.team_id FOR UPDATE;
  SELECT count(*) INTO n FROM team_members WHERE team_id = NEW.team_id;
  IF n >= m THEN
    RAISE EXCEPTION 'TEAM_FULL' USING ERRCODE = 'SP001';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_team_size BEFORE INSERT ON team_members FOR EACH ROW EXECUTE FUNCTION check_team_size();

CREATE TABLE team_invitations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id         uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  invited_email   citext NOT NULL,
  token_hash      text UNIQUE,                         -- NULL tant que l'email n'a pas été envoyé
  status          request_status NOT NULL DEFAULT 'PENDING',
  expires_at      timestamptz,
  sent_at         timestamptz,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_invite_pending ON team_invitations (team_id, invited_email) WHERE status = 'PENDING';
CREATE INDEX idx_invites_team ON team_invitations (team_id, status);

CREATE TABLE ideas (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id     uuid REFERENCES teams(id) ON DELETE SET NULL,
  title       varchar(120) NOT NULL,
  summary     varchar(400) NOT NULL,
  description text,
  theme       varchar(40) NOT NULL,
  status      idea_status NOT NULL DEFAULT 'PUBLISHED',
  looking_for smallint NOT NULL DEFAULT 2 CHECK (looking_for BETWEEN 0 AND 4),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_ideas_upd BEFORE UPDATE ON ideas FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX idx_ideas_status_theme ON ideas (status, theme);
CREATE INDEX idx_ideas_author ON ideas (author_id);
CREATE INDEX idx_ideas_title_trgm ON ideas USING gin (title gin_trgm_ops);

CREATE TABLE idea_skills (
  idea_id    uuid NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  skill_id   int  NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  importance smallint NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  PRIMARY KEY (idea_id, skill_id)
);

CREATE TABLE join_requests (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id    uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  idea_id    uuid REFERENCES ideas(id) ON DELETE SET NULL,
  message    varchar(500),
  status     request_status NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT join_requests_user_team_key UNIQUE (user_id, team_id)
);

CREATE TABLE recommendations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            reco_kind NOT NULL,
  subject_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  target_idea_id  uuid REFERENCES ideas(id) ON DELETE CASCADE,
  target_team_id  uuid REFERENCES teams(id) ON DELETE CASCADE,
  score           numeric(5,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  reasons         jsonb NOT NULL DEFAULT '[]',
  computed_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(target_user_id, target_idea_id, target_team_id) = 1)
);
CREATE INDEX idx_reco_subject ON recommendations (subject_user_id, kind, score DESC);
