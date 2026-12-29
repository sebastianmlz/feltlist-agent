import { getRequestId } from './request-context';

export const LOG_STAGES = [
  'http',
  'plan_and_propose',
  'resolve_catalog',
  'validate_and_fit',
  'fill_gaps',
  'assemble_response',
] as const;
export type LogStage = (typeof LOG_STAGES)[number];

export const LOG_PROVIDERS = ['gemini', 'deezer', 'itunes'] as const;
export type LogProvider = (typeof LOG_PROVIDERS)[number];

export interface StructuredLogEntry {
  event: string;
  requestId?: string;
  stage?: LogStage;
  provider?: LogProvider;
  code?: string;
  status?: number;
  method?: string;
  path?: string;
  durationMs?: number;
  count?: number;
  errorName?: string;
  /** Solo permitido fuera de producción (p. ej. HttpExceptionFilter cuando !config.isProduction). */
  error?: string;
  /** Solo permitido fuera de producción (p. ej. HttpExceptionFilter cuando !config.isProduction). */
  stack?: string;
}

function sanitizePathCandidate(candidate: string | undefined): string {
  const trimmed = candidate?.trim();
  if (!trimmed) return '';
  const queryIndex = trimmed.indexOf('?');
  const hashIndex = trimmed.indexOf('#');
  let cutIndex = trimmed.length;
  if (queryIndex !== -1 && queryIndex < cutIndex) cutIndex = queryIndex;
  if (hashIndex !== -1 && hashIndex < cutIndex) cutIndex = hashIndex;
  return trimmed.slice(0, cutIndex).trim();
}

export function stripQueryFromUrl(rawUrl: string | undefined, fallbackPath?: string): string {
  const primary = sanitizePathCandidate(rawUrl);
  if (primary) return primary;
  const fallback = sanitizePathCandidate(fallbackPath);
  if (fallback) return fallback;
  return '/';
}

export function formatStructuredLog(entry: StructuredLogEntry): string {
  const payload: Record<string, string | number> = {
    event: entry.event,
  };

  const requestId = entry.requestId ?? getRequestId();
  if (requestId !== undefined) payload.requestId = requestId;
  if (entry.stage !== undefined) payload.stage = entry.stage;
  if (entry.provider !== undefined) payload.provider = entry.provider;
  if (entry.code !== undefined) payload.code = entry.code;
  if (entry.status !== undefined) payload.status = entry.status;
  if (entry.method !== undefined) payload.method = entry.method;
  if (entry.path !== undefined) payload.path = entry.path;
  if (entry.durationMs !== undefined && Number.isFinite(entry.durationMs)) {
    payload.durationMs = Math.max(0, Math.round(entry.durationMs));
  }
  if (entry.count !== undefined && Number.isFinite(entry.count) && entry.count >= 0) {
    payload.count = Math.trunc(entry.count);
  }
  if (entry.errorName !== undefined) payload.errorName = entry.errorName;
  if (entry.error !== undefined) payload.error = entry.error;
  if (entry.stack !== undefined) payload.stack = entry.stack;

  return JSON.stringify(payload);
}
