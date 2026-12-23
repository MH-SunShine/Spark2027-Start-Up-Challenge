import { z } from 'zod';
import { unprocessable } from './errors';

z.config(z.locales.fr());

/** Valide `data` avec `schema` ; lève une 422 qui ne répercute jamais la valeur reçue. */
export function parse<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw unprocessable(
      'VALIDATION_ERROR',
      'Données invalides.',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
    );
  }
  return result.data;
}

export const uuid = z.uuid();
export const idParam = z.strictObject({ id: uuid });

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
