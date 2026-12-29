import { z } from 'zod';

const NODE_ENVS = ['development', 'test', 'production'] as const;

export function canonicalizeCorsOrigin(raw: string): string | null {
  const entry = raw.trim();
  if (entry.length === 0) {
    return null;
  }

  if (entry.includes('?') || entry.includes('#') || entry.includes('*')) {
    return null;
  }

  const schemeEnd = entry.indexOf('://');
  if (schemeEnd === -1) {
    return null;
  }

  const authorityStart = schemeEnd + 3;
  const pathStart = entry.indexOf('/', authorityStart);
  const authority =
    pathStart === -1 ? entry.slice(authorityStart) : entry.slice(authorityStart, pathStart);
  if (authority.length === 0 || authority.includes('@')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(entry);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin === 'null'
  ) {
    return null;
  }

  return parsed.origin;
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(NODE_ENVS).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    GEMINI_API_KEY: z.string().trim().default(''),
    GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
    LANGSMITH_TRACING: z
      .union([z.boolean(), z.string()])
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return false;
        if (typeof value === 'boolean') return value;
        const normalized = value.trim().toLowerCase();
        if (normalized === '' || normalized === 'false') return false;
        if (normalized === 'true') return true;
        ctx.addIssue({
          code: 'custom',
          message: 'LANGSMITH_TRACING must be "true" or "false"',
        });
        return z.NEVER;
      }),
    LANGSMITH_API_KEY: z.string().trim().default(''),
    LANGSMITH_PROJECT: z.string().trim().min(1).default('feltlist-agent-evals'),
    LANGSMITH_ENDPOINT: z
      .string()
      .trim()
      .default('')
      .refine(
        (value) => {
          if (value.length === 0) return true;
          try {
            const parsed = new URL(value);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:';
          } catch {
            return false;
          }
        },
        { message: 'LANGSMITH_ENDPOINT must be a valid http(s) URL' },
      ),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((value, ctx) => {
        const rawEntries = value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0);

        if (rawEntries.length === 0) {
          ctx.addIssue({
            code: 'custom',
            message: 'CORS_ORIGINS must include at least one valid http(s) origin',
          });
          return z.NEVER;
        }

        const canonicalOrigins: string[] = [];
        const seen = new Set<string>();
        const invalidEntries: string[] = [];

        for (const entry of rawEntries) {
          const canonical = canonicalizeCorsOrigin(entry);
          if (canonical === null) {
            invalidEntries.push(entry);
            continue;
          }
          if (!seen.has(canonical)) {
            seen.add(canonical);
            canonicalOrigins.push(canonical);
          }
        }

        if (invalidEntries.length > 0) {
          ctx.addIssue({
            code: 'custom',
            message: `CORS_ORIGINS contains invalid origin(s): ${invalidEntries.join(', ')}. Expected comma-separated http(s) origins without paths, credentials, queries, or fragments (e.g. https://feltlist.app, http://localhost:3000)`,
          });
          return z.NEVER;
        }

        return canonicalOrigins;
      }),
    HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(8000),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(25000),
    SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(15000),
    CATALOG_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(5),
    RATE_LIMIT_TTL_MS: z.coerce.number().int().min(1000).default(60000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    MAX_CONCURRENT_GENERATIONS: z.coerce.number().int().min(1).max(50).default(3),
    GEMINI_BUDGET_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
    GEMINI_BUDGET_MAX_CALLS: z.coerce.number().int().min(1).default(5),
    TRUST_PROXY_HOPS: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.coerce.number().int().min(0).max(10).optional(),
    ),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.GEMINI_API_KEY.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when NODE_ENV is production',
      });
    }
    if (env.LANGSMITH_TRACING && env.LANGSMITH_API_KEY.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['LANGSMITH_API_KEY'],
        message: 'LANGSMITH_API_KEY is required when LANGSMITH_TRACING is enabled',
      });
    }
    if (env.NODE_ENV === 'production' && env.LANGSMITH_TRACING) {
      ctx.addIssue({
        code: 'custom',
        path: ['LANGSMITH_TRACING'],
        message: 'LANGSMITH_TRACING must be disabled when NODE_ENV is production',
      });
    }
  })
  .transform((env) => ({
    ...env,
    TRUST_PROXY_HOPS: env.TRUST_PROXY_HOPS ?? (env.NODE_ENV === 'production' ? 1 : 0),
  }));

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
