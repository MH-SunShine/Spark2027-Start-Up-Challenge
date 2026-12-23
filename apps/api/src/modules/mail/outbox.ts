import nodemailer from 'nodemailer';
import type { Config } from '../../config/env';
import type { Queryable } from '../../db/pool';
import type { AppContext } from '../../context';
import { renderEmail, type EmailTemplate } from './templates';

/**
 * Pattern « outbox transactionnelle » : l'email est inséré dans la MÊME transaction que l'action
 * métier. Aucun email n'est envoyé si la transaction échoue, et aucun n'est perdu si le SMTP est en panne.
 */
export async function enqueueEmail(
  q: Queryable,
  email: { to: string; template: EmailTemplate; payload: Record<string, unknown> },
): Promise<void> {
  await q.query(`INSERT INTO email_outbox (to_email, template, payload) VALUES ($1, $2, $3)`, [
    email.to,
    email.template,
    JSON.stringify(email.payload),
  ]);
}

export interface Mailer {
  send(msg: { to: string; subject: string; text: string; html: string }): Promise<void>;
}

export function createMailer(config: Config): Mailer {
  const transport = config.SMTP_HOST
    ? nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_PORT === 465,
        auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS ?? '' } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      })
    : nodemailer.createTransport({ jsonTransport: true }); // développement : n'envoie rien
  return {
    async send(msg) {
      await transport.sendMail({ from: config.MAIL_FROM, ...msg });
    },
  };
}

const MAX_ATTEMPTS = 5;

interface OutboxRow {
  id: string;
  to_email: string;
  template: EmailTemplate;
  payload: Record<string, unknown>;
  attempts: number;
}

/**
 * Traite un lot d'emails dus. Les lignes sont « louées » 5 min (UPDATE ... SKIP LOCKED) puis envoyées
 * hors transaction : plusieurs workers peuvent tourner sans doublon, et un worker qui plante laisse
 * le message être repris à l'expiration du bail. Le payload (jetons) est effacé après traitement final.
 */
export async function processOutbox(ctx: AppContext, mailer: Mailer, batch = 10): Promise<number> {
  const { rows } = await ctx.db.query<OutboxRow>(
    `UPDATE email_outbox SET next_attempt_at = now() + interval '5 minutes', attempts = attempts + 1
      WHERE id IN (SELECT id FROM email_outbox WHERE status = 'QUEUED' AND next_attempt_at <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, to_email, template, payload, attempts`,
    [batch],
  );
  for (const row of rows) {
    try {
      const rendered = renderEmail(row.template, row.payload, ctx.config);
      await mailer.send({ to: row.to_email, ...rendered });
      await ctx.db.query(`UPDATE email_outbox SET status = 'SENT', sent_at = now(), payload = '{}', error = NULL WHERE id = $1`, [row.id]);
    } catch (err) {
      const message = (err as Error).message.replace(/[\r\n]+/g, ' ').slice(0, 300);
      ctx.logger.warn({ outboxId: row.id, template: row.template, attempts: row.attempts }, 'email_send_failed');
      if (row.attempts >= MAX_ATTEMPTS) {
        await ctx.db.query(`UPDATE email_outbox SET status = 'FAILED', payload = '{}', error = $2 WHERE id = $1`, [row.id, message]);
      } else {
        await ctx.db.query(
          `UPDATE email_outbox SET next_attempt_at = now() + (power(2, attempts) * interval '1 minute'), error = $2 WHERE id = $1`,
          [row.id, message],
        );
      }
    }
  }
  return rows.length;
}
