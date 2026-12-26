import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { REQUEST_ID_HEADER } from './request-id.middleware';

export const CORS_ALLOWED_METHODS = ['GET', 'POST', 'OPTIONS'] as const;
export const CORS_ALLOWED_HEADERS = ['Content-Type', 'Accept', REQUEST_ID_HEADER] as const;
export const CORS_EXPOSED_HEADERS = [REQUEST_ID_HEADER, 'Retry-After'] as const;

export function createCorsOptions(allowedOrigins: readonly string[]): CorsOptions {
  const origins = new Set(allowedOrigins.map((origin) => origin.trim()).filter(Boolean));

  return {
    origin(requestOrigin, callback) {
      callback(null, !requestOrigin || origins.has(requestOrigin));
    },
    methods: [...CORS_ALLOWED_METHODS],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
    credentials: false,
    optionsSuccessStatus: 204,
  };
}
