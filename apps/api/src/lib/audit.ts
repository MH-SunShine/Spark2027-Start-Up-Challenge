import type { Queryable } from '../db/pool';

export interface AuditEntry {
  actorId: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  meta?: Record<string, unknown>;
}

/** Trace d'audit ; `meta` ne doit jamais contenir de secret ni de donnée personnelle superflue. */
export async function audit(q: Queryable, e: AuditEntry): Promise<void> {
  await q.query(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, meta) VALUES ($1, $2, $3, $4, $5)`, [
    e.actorId,
    e.action,
    e.entity ?? null,
    e.entityId ?? null,
    e.meta ? JSON.stringify(e.meta) : null,
  ]);
}
