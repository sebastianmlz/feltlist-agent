import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { AppEnv } from './env.schema';

export const APP_ENV_TOKEN = Symbol('APP_ENV_TOKEN');

export function disableLangChainAutoTracing(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of ['LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2']) {
    const value = env[key]?.trim().toLowerCase();
    if (value && value !== 'false') env[key] = 'false';
  }
}

@Injectable()
export class AppConfigService implements OnModuleInit {
  constructor(@Inject(APP_ENV_TOKEN) private readonly env: AppEnv) {}

  onModuleInit(): void {
    // Solo los evals adjuntan trazas explícitas según la configuración ya validada.
    disableLangChainAutoTracing(process.env);
  }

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

  get requestTimeoutMs(): number {
    return this.env.REQUEST_TIMEOUT_MS;
  }

  get shutdownDrainTimeoutMs(): number {
    return this.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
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

  get maxConcurrentGenerations(): number {
    return this.env.MAX_CONCURRENT_GENERATIONS;
  }

  get geminiBudgetWindowMs(): number {
    return this.env.GEMINI_BUDGET_WINDOW_MS;
  }

  get geminiBudgetMaxCalls(): number {
    return this.env.GEMINI_BUDGET_MAX_CALLS;
  }

  get trustProxyHops(): number {
    return this.env.TRUST_PROXY_HOPS;
  }
}
