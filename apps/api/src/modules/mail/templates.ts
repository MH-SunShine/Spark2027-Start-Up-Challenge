import type { Config } from '../../config/env';

export type EmailTemplate = 'verify-email' | 'reset-password' | 'team-invitation' | 'urgent-alert';

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Empêche l'injection d'en-têtes (CR/LF) et borne la longueur du sujet. */
const oneLine = (s: unknown, max = 120): string => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

function layout(title: string, bodyHtml: string, cta?: { label: string; url: string }): string {
  const button = cta
    ? `<p style="margin:24px 0"><a href="${esc(cta.url)}" style="background:#2f6bff;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600">${esc(cta.label)}</a></p>
       <p style="font-size:12px;color:#667">Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br>${esc(cta.url)}</p>`
    : '';
  return `<!doctype html><html lang="fr"><body style="margin:0;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif;color:#10162f">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:12px;padding:32px">
  <tr><td><h1 style="margin:0 0 16px;font-size:22px">${esc(title)}</h1>${bodyHtml}${button}
  <p style="margin-top:32px;font-size:12px;color:#667">SPARK – Start-Ups Challenge 2027 · IEEE USTO</p></td></tr></table></td></tr></table></body></html>`;
}

/** Les jetons sont placés dans le fragment (#) : ils ne sont ni envoyés au serveur ni présents dans les Referer. */
export function renderEmail(template: EmailTemplate, payload: Record<string, unknown>, config: Pick<Config, 'PUBLIC_URL'>): RenderedEmail {
  const base = config.PUBLIC_URL.replace(/\/$/, '');
  switch (template) {
    case 'verify-email': {
      const url = `${base}/verify-email#token=${encodeURIComponent(String(payload.token))}`;
      return {
        subject: 'Confirmez votre adresse email – SPARK',
        text: `Bonjour ${oneLine(payload.fullName)},\n\nConfirmez votre adresse email (lien valable 24 h) :\n${url}\n\nSi vous n'êtes pas à l'origine de cette inscription, ignorez ce message.`,
        html: layout('Confirmez votre adresse email', `<p>Bonjour ${esc(payload.fullName)},</p><p>Merci de votre inscription à SPARK. Ce lien est valable 24 heures.</p>`, { label: 'Confirmer mon email', url }),
      };
    }
    case 'reset-password': {
      const url = `${base}/reset-password#token=${encodeURIComponent(String(payload.token))}`;
      return {
        subject: 'Réinitialisation de votre mot de passe – SPARK',
        text: `Bonjour ${oneLine(payload.fullName)},\n\nPour choisir un nouveau mot de passe (lien valable 1 h) :\n${url}\n\nSi vous n'avez rien demandé, ignorez ce message : votre mot de passe reste inchangé.`,
        html: layout('Réinitialisation du mot de passe', `<p>Bonjour ${esc(payload.fullName)},</p><p>Vous avez demandé à réinitialiser votre mot de passe. Ce lien est valable 1 heure. Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.</p>`, { label: 'Choisir un nouveau mot de passe', url }),
      };
    }
    case 'team-invitation': {
      const url = `${base}/invitations/accept#token=${encodeURIComponent(String(payload.token))}`;
      return {
        subject: oneLine(`${payload.inviterName} vous invite à rejoindre l'équipe ${payload.teamName} – SPARK`, 150),
        text: `${oneLine(payload.inviterName)} vous invite à rejoindre l'équipe « ${oneLine(payload.teamName)} » pour SPARK – Start-Ups Challenge 2027.\n\nAccepter l'invitation (valable 7 jours) :\n${url}`,
        html: layout("Invitation à rejoindre une équipe", `<p><strong>${esc(payload.inviterName)}</strong> vous invite à rejoindre l'équipe <strong>${esc(payload.teamName)}</strong> pour SPARK – Start-Ups Challenge 2027. L'invitation est valable 7 jours.</p>`, { label: "Accepter l'invitation", url }),
      };
    }
    case 'urgent-alert': {
      const text = `Message URGENT reçu via le formulaire de contact\n\nDe : ${oneLine(payload.name)} <${oneLine(payload.email, 254)}>\nSujet : ${oneLine(payload.subject, 150)}\n\n${String(payload.message ?? '').slice(0, 5000)}`;
      return {
        subject: oneLine(`[URGENT] ${payload.subject}`, 150),
        text,
        html: layout('Message urgent', `<p><strong>De :</strong> ${esc(payload.name)} &lt;${esc(payload.email)}&gt;</p><p><strong>Sujet :</strong> ${esc(payload.subject)}</p><pre style="white-space:pre-wrap;font-family:inherit">${esc(payload.message)}</pre>`),
      };
    }
  }
}
