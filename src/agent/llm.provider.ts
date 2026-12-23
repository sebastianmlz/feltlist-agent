import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { DomainException } from '@/common';
import { AppConfigService } from '@/config';
import {
  DEFAULT_LLM_SCHEMA_NAME,
  type LlmErrorContext,
  mapLlmError,
  toGeminiJsonSchema,
  validateStructuredOutput,
} from './llm.errors';
import {
  GEMINI_CHAT_MODEL_FACTORY_TOKEN,
  type ChatModelLike,
  type GeminiChatModelFactory,
  type GeminiChatModelFactoryConfig,
  type LlmMessage,
  type LlmProvider,
  type LlmStructuredRequest,
  type LlmStructuredRequestWithParser,
  type StructuredRunnableLike,
} from './llm.types';

export function createGeminiChatModel(
  config: GeminiChatModelFactoryConfig,
): ChatGoogleGenerativeAI {
  return new ChatGoogleGenerativeAI({ ...config, maxRetries: 0 });
}

export const defaultGeminiChatModelFactory: GeminiChatModelFactory = (config) => {
  const model = createGeminiChatModel(config);
  return {
    withStructuredOutput(schema, options) {
      const runnable = model.withStructuredOutput(schema, options);
      return {
        invoke: (input, invokeOptions) =>
          runnable.invoke(
            input.map(({ role, content }) => ({ role, content })),
            invokeOptions,
          ),
      };
    },
  };
};

async function invokeWithTimeout(
  runnable: StructuredRunnableLike,
  messages: LlmMessage[],
  delay: number,
  context: LlmErrorContext,
  signal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(() => {
    context.timedOut = true;
    abort();
  }, delay);
  signal?.addEventListener('abort', abort, { once: true });

  // La carrera limita la espera incluso si el SDK ignora la señal.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
  });
  try {
    return await Promise.race([
      runnable.invoke(messages, { signal: controller.signal, maxRetries: 0 }),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    controller.signal.onabort = null;
    signal?.removeEventListener('abort', abort);
  }
}

@Injectable()
export class GeminiLlmProvider implements LlmProvider {
  private readonly models = new Map<number | 'default', ChatModelLike>();

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(GEMINI_CHAT_MODEL_FACTORY_TOKEN)
    private readonly modelFactory: GeminiChatModelFactory = defaultGeminiChatModelFactory,
  ) {}

  generateStructured<T>(request: LlmStructuredRequestWithParser<T>): Promise<T>;
  generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T>;
  async generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
    const userPrompt = request.userPrompt.trim();
    if (!userPrompt) {
      throw new DomainException(
        'LLM_UNAVAILABLE',
        'LLM prompt must not be empty',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const apiKey = this.config.geminiApiKey.trim();
    if (!apiKey) {
      throw new DomainException(
        'LLM_UNAVAILABLE',
        'Gemini API key is not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (request.signal?.aborted) {
      throw mapLlmError(undefined, { aborted: true });
    }

    const messages: LlmMessage[] = [];
    const systemPrompt = request.systemPrompt?.trim();
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });

    const schemaName = request.schemaName?.trim() || DEFAULT_LLM_SCHEMA_NAME;
    const context: LlmErrorContext = { schemaName };
    try {
      const schema = toGeminiJsonSchema(request.schema);
      const model = this.getModel(apiKey, request.temperature);
      const runnable = model.withStructuredOutput(schema, { name: schemaName });
      const { timeoutMs, signal } = request;
      const delay =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.trunc(timeoutMs)
          : this.config.httpTimeoutMs;
      const raw = await invokeWithTimeout(runnable, messages, delay, context, signal);
      return validateStructuredOutput<T>(raw, request);
    } catch (error) {
      throw mapLlmError(error, { ...context, aborted: request.signal?.aborted });
    }
  }

  private getModel(apiKey: string, temperature?: number): ChatModelLike {
    const key = temperature !== undefined && Number.isFinite(temperature) ? temperature : 'default';
    const cached = this.models.get(key);
    if (cached) return cached;

    const model = this.modelFactory({
      apiKey,
      model: this.config.geminiModel,
      maxRetries: 0,
      ...(key === 'default' ? {} : { temperature: key }),
    });
    this.models.set(key, model);
    return model;
  }
}
