import { z } from 'zod';
import { fullNameField, interestList, linkList, passwordField, phoneField, skillList, usernameField } from '../../lib/fields';

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s === '' ? null : s))
    .nullable();

// Liste blanche des champs modifiables : role, email, is_active… ne sont volontairement PAS présents.
export const updateMeSchema = z
  .strictObject({
    fullName: fullNameField,
    username: usernameField,
    phone: phoneField,
    bio: nullableText(500),
    university: nullableText(120),
    studyLevel: nullableText(40),
    isProfilePublic: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Aucun champ à modifier.');

export const skillsBody = z.strictObject({ skills: skillList });
export const interestsBody = z.strictObject({ interests: interestList });
export const linksBody = z.strictObject({ links: linkList });

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordField,
});
export const deleteAccountSchema = z.strictObject({ password: z.string().min(1).max(128) });
export const usernameParam = z.strictObject({ username: usernameField });
