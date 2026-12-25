import { Inject, Injectable } from '@nestjs/common';
import type { AppEnv } from './env.schema';

export const APP_ENV_TOKEN = Symbol('APP_ENV_TOKEN');

@Injectable()
export class AppConfigService {
  constructor(@Inject(APP_ENV_TOKEN) private readonly env: AppEnv) {}

  get nodeEnv(): AppEnv['NODE_ENV'] {
    return this.env.NODE_ENV;
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === 'production';
  }

  get port(): number {
    return this.env.PORT;
  }

  get geminiApiKey(): string {
    return this.env.GEMINI_API_KEY;
  }

  get geminiModel(): string {
    return this.env.GEMINI_MODEL;
  }

  get langsmithTracing(): boolean {
    return this.env.LANGSMITH_TRACING;
  }

  get langsmithApiKey(): string {
    return this.env.LANGSMITH_API_KEY;
  }

  get langsmithProject(): string {
    return this.env.LANGSMITH_PROJECT;
  }

  get langsmithEndpoint(): string | undefined {
    return this.env.LANGSMITH_ENDPOINT || undefined;
  }

  get corsOrigins(): readonly string[] {
    return this.env.CORS_ORIGINS;
  }

  get httpTimeoutMs(): number {
    return this.env.HTTP_TIMEOUT_MS;
  }

  get catalogConcurrency(): number {
    return this.env.CATALOG_CONCURRENCY;
  }

  get rateLimitTtlMs(): number {
    return this.env.RATE_LIMIT_TTL_MS;
  }

  get rateLimitMax(): number {
    return this.env.RATE_LIMIT_MAX;
  }
}
