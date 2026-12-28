import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { authenticate, requireVerifiedEmail } from '../../middlewares/auth';
import type { Limiters } from '../../middlewares/rateLimit';
import { memberEmailList, teamNameField } from '../../lib/fields';
import { parse, uuid } from '../../lib/validate';
import { tokenSchema } from '../auth/auth.schema';
import * as service from './teams.service';

const createSchema = z.strictObject({
  name: teamNameField,
  size: z.number().int().min(1).max(5),
  description: z.string().trim().max(500).optional(),
  memberEmails: memberEmailList.default([]),
});
const inviteSchema = z.strictObject({ emails: memberEmailList.min(1) });
const slugParam = z.strictObject({ slug: z.string().regex(/^[a-z0-9-]{1,80}$/) });
const memberParams = z.strictObject({ id: uuid, userId: uuid });
const idParam = z.strictObject({ id: uuid });

export function teamsRouter(ctx: AppContext, limits: Limiters): Router {
  const r = Router();
  r.use(['/teams', '/invitations'], authenticate(ctx));
  r.use(['/teams', '/invitations'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  r.post('/teams', async (req, res) => {
    const team = await service.createTeamForUser(ctx, req.user!, parse(createSchema, req.body));
    res.status(201).json({ data: team });
  });

  r.get('/teams/:slug', async (req, res) => {
    const { slug } = parse(slugParam, req.params);
    res.json({ data: await service.getTeamBySlug(ctx, req.user!, slug) });
  });

  // Inviter = écrire à des tiers : compte vérifié obligatoire + limite de débit par utilisateur.
  r.post('/teams/:id/invitations', requireVerifiedEmail, limits.perUserEmailFlow, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const { emails } = parse(inviteSchema, req.body);
    const count = await service.inviteMembers(ctx, req.user!, id, emails);
    res.status(202).json({ data: { invited: count } });
  });

  r.delete('/teams/:id/members/:userId', async (req, res) => {
    const { id, userId } = parse(memberParams, req.params);
    await service.removeMember(ctx, req.user!, id, userId);
    res.status(204).end();
  });

  r.post('/invitations/accept', async (req, res) => {
    const { token } = parse(tokenSchema, req.body);
    res.json({ data: await service.acceptInvitation(ctx, req.user!, token) });
  });

  return r;
}
