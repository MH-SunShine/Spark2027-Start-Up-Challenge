import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { hashIp } from '../../lib/crypto';
import { emailField } from '../../lib/fields';
import { parse } from '../../lib/validate';
import type { Limiters } from '../../middlewares/rateLimit';
import { enqueueEmail } from '../mail/outbox';

const contactSchema = z.strictObject({
  name: z.string().trim().min(2).max(100),
  email: emailField,
  subject: z.string().trim().min(3).max(150),
  message: z.string().trim().min(10).max(5000),
  isUrgent: z.boolean().default(false),
  website: z.string().max(200).optional(), // champ piège (honeypot) : invisible pour un humain
});

export function contactRouter(ctx: AppContext, limits: Limiters): Router {
  const r = Router();

  r.post('/contact', limits.contact, async (req, res) => {
    const input = parse(contactSchema, req.body);
    // Un robot qui remplit le champ piège reçoit la même réponse de succès, mais rien n'est enregistré.
    if (input.website && input.website.trim() !== '') {
      res.status(202).json({ data: { received: true } });
      return;
    }
    await ctx.db.tx(async (c) => {
      await c.query(
        `INSERT INTO contact_messages (name, email, subject, message, is_urgent, ip_hash) VALUES ($1, $2, $3, $4, $5, $6)`,
        [input.name, input.email, input.subject, input.message, input.isUrgent, hashIp(req.ip, ctx.config.IP_HASH_SALT)],
      );
      if (input.isUrgent) {
        await enqueueEmail(c, {
          to: ctx.config.URGENT_EMAIL,
          template: 'urgent-alert',
          payload: { name: input.name, email: input.email, subject: input.subject, message: input.message },
        });
      }
    });
    res.status(202).json({ data: { received: true } });
  });

  return r;
}
