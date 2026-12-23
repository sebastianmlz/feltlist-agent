import type { z } from 'zod';

export const LLM_PROVIDER_TOKEN = Symbol('LLM_PROVIDER_TOKEN');
export const GEMINI_CHAT_MODEL_FACTORY_TOKEN = Symbol('GEMINI_CHAT_MODEL_FACTORY_TOKEN');

export type LlmMessageRole = 'system' | 'user';

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
}

interface LlmStructuredRequestBase {
  systemPrompt?: string;
  userPrompt: string;
  schemaName?: string;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LlmStructuredRequestWithSchema<T> extends LlmStructuredRequestBase {
  schema: z.ZodType<T>;
  parse?: undefined;
}

export interface LlmStructuredRequestWithParser<T> extends LlmStructuredRequestBase {
  schema: z.ZodType<unknown>;
  parse: (raw: unknown) => T;
}

export type LlmStructuredRequest<T> =
  LlmStructuredRequestWithSchema<T> | LlmStructuredRequestWithParser<T>;

export interface LlmProvider {
  generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T>;
}

export interface GeminiChatModelFactoryConfig {
  apiKey: string;
  model: string;
  maxRetries: 0;
  temperature?: number;
}

export interface StructuredInvokeOptions {
  signal?: AbortSignal;
  maxRetries?: number;
}

export interface StructuredRunnableLike {
  invoke(input: readonly LlmMessage[], options?: StructuredInvokeOptions): Promise<unknown>;
}

export interface ChatModelLike {
  withStructuredOutput(
    schema: Record<string, unknown>,
    config?: { name?: string },
  ): StructuredRunnableLike;
}

export type GeminiChatModelFactory = (config: GeminiChatModelFactoryConfig) => ChatModelLike;
