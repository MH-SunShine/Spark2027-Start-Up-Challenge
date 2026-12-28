import { Router } from 'express';
import type { AppContext } from '../../context';

export function contentRouter(ctx: AppContext): Router {
  const r = Router();

  // Données publiques de la page d'accueil, en une requête agrégée (cache navigateur/CDN 60 s).
  r.get('/event', async (_req, res) => {
    const q = ctx.db;
    const [settings, days, sessions, orgs, faqs, links] = await Promise.all([
      q.query(`SELECT name, tagline, description, start_at AS "startAt", end_at AS "endAt", registration_opens_at AS "registrationOpensAt",
                      registration_closes_at AS "registrationClosesAt", venue, max_team_size AS "maxTeamSize" FROM event_settings WHERE id = 1`),
      q.query(`SELECT id, day_number AS "dayNumber", event_date AS "date", title, description, icon FROM event_days ORDER BY day_number`),
      q.query(`SELECT s.id, d.day_number AS "dayNumber", s.title, s.description, s.type, s.starts_at AS "startsAt", s.ends_at AS "endsAt",
                      s.location, s.speaker_name AS "speaker"
                 FROM sessions s JOIN event_days d ON d.id = s.day_id WHERE s.is_published ORDER BY s.starts_at`),
      q.query<{ kind: 'PARTNER' | 'SPONSOR' }>(`SELECT id, kind, name, tier, logo_url AS "logoUrl", website_url AS "websiteUrl" FROM organizations WHERE is_active ORDER BY kind, sort_order, name`),
      q.query(`SELECT id, category, question, answer FROM faqs WHERE is_published ORDER BY sort_order, id`),
      q.query(`SELECT id, platform, label, url, placement FROM social_links WHERE is_active ORDER BY sort_order, id`),
    ]);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      data: {
        event: settings.rows[0] ?? null,
        days: days.rows,
        sessions: sessions.rows,
        partners: orgs.rows.filter((o) => o.kind === 'PARTNER'),
        sponsors: orgs.rows.filter((o) => o.kind === 'SPONSOR'),
        faqs: faqs.rows,
        socialLinks: links.rows,
      },
    });
  });

  // Référentiel des compétences (liste courte et stable).
  r.get('/skills', async (_req, res) => {
    const { rows } = await ctx.db.query(`SELECT id, name, category FROM skills ORDER BY category, name`);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ data: rows });
  });

  return r;
}
