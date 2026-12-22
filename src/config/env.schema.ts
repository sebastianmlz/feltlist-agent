import { z } from 'zod';

const NODE_ENVS = ['development', 'test', 'production'] as const;

const envSchema = z
  .object({
    NODE_ENV: z.enum(NODE_ENVS).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    GEMINI_API_KEY: z.string().trim().default(''),
    GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
      )
      .refine((origins) => origins.length > 0, {
        message: 'CORS_ORIGINS must include at least one valid origin',
      }),
    HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(8000),
    CATALOG_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(5),
    RATE_LIMIT_TTL_MS: z.coerce.number().int().min(1000).default(60000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.GEMINI_API_KEY.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when NODE_ENV is production',
      });
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(raw: Record<string, string | undefined>): AppEnv {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join('.') : 'env';
        return `- ${key}: ${issue.message}`;
      })
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}
