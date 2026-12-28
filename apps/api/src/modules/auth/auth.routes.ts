import { Router, type Response } from 'express';
import type { AppContext } from '../../context';
import { authenticate, requireCsrfHeader } from '../../middlewares/auth';
import type { Limiters } from '../../middlewares/rateLimit';
import { unauthorized } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../../lib/audit';
import { forgotSchema, loginSchema, registerSchema, resetSchema, tokenSchema } from './auth.schema';
import * as service from './auth.service';
import { clearRefreshCookie, REFRESH_COOKIE, revokeAllUserSessions, revokeRefreshToken, setRefreshCookie } from './sessions';

export function authRouter(ctx: AppContext, limits: Limiters): Router {
  const r = Router();
  const auth = authenticate(ctx);
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const sendSession = (res: Response, s: service.SessionResult, status = 200) => {
    setRefreshCookie(ctx, res, s.refresh);
    res.status(status).json({ data: { user: s.user, accessToken: s.accessToken, expiresIn: s.expiresIn } });
  };
  const meta = (req: { ip?: string; get(name: string): string | undefined }) => ({ ip: req.ip, userAgent: req.get('user-agent') });

  r.post('/register', limits.register, async (req, res) => {
    const input = parse(registerSchema, req.body);
    sendSession(res, await service.register(ctx, input, meta(req)), 201);
  });

  r.post('/login', limits.loginIp, limits.loginAccount, async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    sendSession(res, await service.login(ctx, email, password, meta(req)));
  });

  r.post('/refresh', requireCsrfHeader, async (req, res) => {
    const raw: unknown = req.cookies?.[REFRESH_COOKIE];
    if (typeof raw !== 'string' || raw.length < 20 || raw.length > 200) throw unauthorized('SESSION_INVALID', 'Session expirée, reconnectez-vous.');
    // En cas d'échec on ne touche PAS au cookie : avec deux onglets concurrents, la réponse perdante
    // ne doit pas effacer le cookie neuf posé par la réponse gagnante.
    sendSession(res, await service.refreshSession(ctx, raw, meta(req)));
  });

  r.post('/logout', requireCsrfHeader, async (req, res) => {
    const raw: unknown = req.cookies?.[REFRESH_COOKIE];
    if (typeof raw === 'string' && raw.length <= 200) await revokeRefreshToken(ctx.db, raw);
    clearRefreshCookie(ctx, res);
    res.status(204).end();
  });

  r.post('/logout-all', auth, async (req, res) => {
    await revokeAllUserSessions(ctx.db, req.user!.id);
    await audit(ctx.db, { actorId: req.user!.id, action: 'auth.logout_all', entity: 'user', entityId: req.user!.id });
    clearRefreshCookie(ctx, res);
    res.status(204).end();
  });

  r.post('/verify-email', limits.forgotIp, async (req, res) => {
    const { token } = parse(tokenSchema, req.body);
    await service.verifyEmail(ctx, token);
    res.json({ data: { verified: true } });
  });

  r.post('/resend-verification', auth, limits.perUserEmailFlow, async (req, res) => {
    await service.resendVerification(ctx, req.user!.id);
    res.status(202).json({ data: { sent: true } }); // même réponse que le compte soit déjà vérifié ou non
  });

  r.post('/forgot-password', limits.forgotIp, limits.forgotAccount, async (req, res) => {
    const { email } = parse(forgotSchema, req.body);
    await service.forgotPassword(ctx, email);
    res.status(202).json({ data: { message: 'Si un compte correspond, un email vient d’être envoyé.' } });
  });

  r.post('/reset-password', limits.forgotIp, async (req, res) => {
    const { token, password } = parse(resetSchema, req.body);
    await service.resetPassword(ctx, token, password);
    res.json({ data: { reset: true } });
  });

  return r;
}
