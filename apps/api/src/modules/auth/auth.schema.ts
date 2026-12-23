import { z } from 'zod';
import {
  emailField,
  fullNameField,
  interestList,
  memberEmailList,
  neededSkillList,
  passwordField,
  phoneField,
  skillList,
  slugField,
  teamNameField,
  usernameField,
  withPasswordPolicy,
} from '../../lib/fields';

const base = {
  fullName: fullNameField,
  username: usernameField,
  email: emailField,
  phone: phoneField,
  password: passwordField,
  acceptRules: z.literal(true, { error: 'Vous devez accepter le règlement.' }),
};

// Un schéma strict par parcours : tout champ inconnu (ex. « role ») est rejeté → pas de mass assignment.
const hasTeam = z.strictObject({
  ...base,
  mode: z.literal('HAS_TEAM'),
  team: z.strictObject({
    name: teamNameField,
    size: z.number().int().min(1).max(5),
    memberEmails: memberEmailList.default([]),
    description: z.string().trim().max(500).optional(),
  }),
  skills: skillList.default([]),
  interests: interestList.default([]),
});

const hasIdea = z.strictObject({
  ...base,
  mode: z.literal('HAS_IDEA'),
  idea: z.strictObject({
    title: z.string().trim().min(3).max(120),
    summary: z.string().trim().min(10).max(400),
    description: z.string().trim().max(4000).optional(),
    theme: slugField,
    lookingFor: z.number().int().min(0).max(4).default(2),
    neededSkills: neededSkillList.default([]),
  }),
  skills: skillList.default([]),
  interests: interestList.default([]),
});

const noIdea = z.strictObject({
  ...base,
  mode: z.literal('NO_IDEA'),
  skills: skillList.min(1, 'Indiquez au moins une compétence.'),
  interests: interestList.default([]),
});

export const registerSchema = withPasswordPolicy(z.discriminatedUnion('mode', [hasTeam, hasIdea, noIdea])).superRefine((v, ctx) => {
  if (v.mode === 'HAS_TEAM') {
    if (v.team.memberEmails.length > v.team.size - 1) {
      ctx.addIssue({ code: 'custom', path: ['team', 'memberEmails'], message: "Plus d'invités que de places dans l'équipe." });
    }
    if (v.team.memberEmails.includes(v.email)) {
      ctx.addIssue({ code: 'custom', path: ['team', 'memberEmails'], message: 'Votre propre adresse ne peut pas être invitée.' });
    }
  }
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.strictObject({
  email: emailField,
  password: z.string().min(1).max(128),
});

export const tokenSchema = z.strictObject({ token: z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/) });
export const forgotSchema = z.strictObject({ email: emailField });
export const resetSchema = z.strictObject({ token: tokenSchema.shape.token, password: passwordField });
