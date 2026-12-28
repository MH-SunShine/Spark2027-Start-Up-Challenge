import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { authenticate, requireRole } from '../../middlewares/auth';
import { audit } from '../../lib/audit';
import { forbidden, notFound } from '../../lib/errors';
import { idParam, paginationSchema, parse } from '../../lib/validate';
import { revokeAllUserSessions } from '../auth/sessions';

const ROLES = ['PARTICIPANT', 'MENTOR', 'JURY', 'VOLUNTEER', 'SPONSOR', 'ORGANIZER', 'ADMIN'] as const;
const listQuery = paginationSchema.extend({
  q: z.string().trim().max(50).optional(),
  role: z.enum(ROLES).optional(),
  mode: z.enum(['HAS_TEAM', 'HAS_IDEA', 'NO_IDEA']).optional(),
});
const roleBody = z.strictObject({ role: z.enum(ROLES) });
const statusBody = z.strictObject({ isActive: z.boolean() });

/** Échappe les jokers LIKE pour que la recherche utilisateur soit littérale. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export function adminRouter(ctx: AppContext): Router {
  const r = Router();
  r.use(authenticate(ctx));
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Staff (organisateurs + admins) : consultation des inscrits.
  r.get('/users', requireRole('ORGANIZER', 'ADMIN'), async (req, res) => {
    const { page, pageSize, q, role, mode } = parse(listQuery, req.query);
    const where: string[] = [];
    const values: unknown[] = [];
    if (q) {
      values.push(`%${escapeLike(q)}%`);
      where.push(`(full_name ILIKE $${values.length} OR username::text ILIKE $${values.length} OR email::text ILIKE $${values.length})`);
    }
    if (role) { values.push(role); where.push(`role = $${values.length}`); }
    if (mode) { values.push(mode); where.push(`registration_mode = $${values.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM users ${clause}`, values);
    const rows = await ctx.db.query(
      `SELECT id, full_name AS "fullName", username, email, phone, role, registration_mode AS "registrationMode",
              (email_verified_at IS NOT NULL) AS "emailVerified", is_active AS "isActive", created_at AS "createdAt"
         FROM users ${clause} ORDER BY created_at DESC, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, (page - 1) * pageSize],
    );
    res.json({ data: rows.rows, meta: { page, pageSize, total: total.rows[0]?.n ?? 0 } });
  });

  // Gestion des rôles et des comptes : ADMIN uniquement.
  r.patch('/users/:id/role', requireRole('ADMIN'), async (req, res) => {
    const { id } = parse(idParam, req.params);
    const { role } = parse(roleBody, req.body);
    if (id === req.user!.id) throw forbidden('Vous ne pouvez pas modifier votre propre rôle.'); // évite de perdre le dernier admin
    await ctx.db.tx(async (c) => {
      const prev = await c.query<{ role: string }>(`SELECT role FROM users WHERE id = $1 FOR UPDATE`, [id]);
      if (!prev.rows[0]) throw notFound('Utilisateur introuvable.');
      await c.query(`UPDATE users SET role = $2 WHERE id = $1`, [id, role]);
      await audit(c, { actorId: req.user!.id, action: 'admin.set_role', entity: 'user', entityId: id, meta: { from: prev.rows[0].role, to: role } });
    });
    res.json({ data: { id, role } });
  });

  r.patch('/users/:id/status', requireRole('ADMIN'), async (req, res) => {
    const { id } = parse(idParam, req.params);
    const { isActive } = parse(statusBody, req.body);
    if (id === req.user!.id) throw forbidden('Vous ne pouvez pas désactiver votre propre compte.');
    await ctx.db.tx(async (c) => {
      const upd = await c.query(`UPDATE users SET is_active = $2 WHERE id = $1`, [id, isActive]);
      if (upd.rowCount === 0) throw notFound('Utilisateur introuvable.');
      if (!isActive) await revokeAllUserSessions(c, id);
      await audit(c, { actorId: req.user!.id, action: 'admin.set_status', entity: 'user', entityId: id, meta: { isActive } });
    });
    res.json({ data: { id, isActive } });
  });

  return r;
}
