import { Router } from 'express';
import type { AppContext } from '../../context';
import { authenticate } from '../../middlewares/auth';
import type { Limiters } from '../../middlewares/rateLimit';
import { parse } from '../../lib/validate';
import { withTx } from '../../lib/tx';
import { replaceInterests, replaceLinks, replaceSkills } from './users.repo';
import { changePasswordSchema, deleteAccountSchema, interestsBody, linksBody, skillsBody, updateMeSchema, usernameParam } from './users.schema';
import * as service from './users.service';
import { clearRefreshCookie, setRefreshCookie } from '../auth/sessions';

export function usersRouter(ctx: AppContext, limits: Limiters): Router {
  const r = Router();
  // Authentification limitée à NOS chemins : ce routeur est monté à la racine de l'API et ne doit pas
  // transformer en 401 les routes publiques ou les 404 qui suivent.
  r.use(['/me', '/participants'], authenticate(ctx));
  r.use(['/me', '/participants'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store'); // données personnelles : jamais en cache partagé
    next();
  });

  r.get('/me', async (req, res) => {
    res.json({ data: await service.getMe(ctx, req.user!.id) });
  });

  r.patch('/me', async (req, res) => {
    res.json({ data: await service.updateMe(ctx, req.user!.id, parse(updateMeSchema, req.body)) });
  });

  r.put('/me/skills', async (req, res) => {
    const { skills } = parse(skillsBody, req.body);
    await withTx(ctx, (c) => replaceSkills(c, req.user!.id, skills));
    res.json({ data: await service.getMe(ctx, req.user!.id) });
  });

  r.put('/me/interests', async (req, res) => {
    const { interests } = parse(interestsBody, req.body);
    await withTx(ctx, (c) => replaceInterests(c, req.user!.id, interests));
    res.json({ data: await service.getMe(ctx, req.user!.id) });
  });

  r.put('/me/links', async (req, res) => {
    const { links } = parse(linksBody, req.body);
    await withTx(ctx, (c) => replaceLinks(c, req.user!.id, links));
    res.json({ data: await service.getMe(ctx, req.user!.id) });
  });

  r.post('/me/password', limits.perUserSensitive, async (req, res) => {
    const { currentPassword, newPassword } = parse(changePasswordSchema, req.body);
    const s = await service.changePassword(ctx, req.user!, currentPassword, newPassword, { ip: req.ip, userAgent: req.get('user-agent') });
    setRefreshCookie(ctx, res, s.refresh);
    res.json({ data: { user: s.user, accessToken: s.accessToken, expiresIn: s.expiresIn } });
  });

  r.delete('/me', limits.perUserSensitive, async (req, res) => {
    const { password } = parse(deleteAccountSchema, req.body);
    await service.deleteAccount(ctx, req.user!, password);
    clearRefreshCookie(ctx, res);
    res.status(204).end();
  });

  r.get('/participants/:username', async (req, res) => {
    const { username } = parse(usernameParam, req.params);
    res.json({ data: await service.getPublicProfile(ctx, req.user!, username) });
  });

  return r;
}
