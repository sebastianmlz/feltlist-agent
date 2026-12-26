import { Global, type INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types';
import {
  GEMINI_BUDGET_NOW_TOKEN,
  GEMINI_CHAT_MODEL_FACTORY_TOKEN,
  type GeminiChatModelFactory,
  type LlmMessage,
} from '@/agent';
import { AppModule } from '@/app.module';
import { configureApp } from '@/app.setup';
import {
  DEEZER_FETCH_TOKEN,
  DEEZER_NOW_TOKEN,
  ITUNES_FETCH_TOKEN,
  ITUNES_NOW_TOKEN,
  type FetchLike,
  type NowLike,
} from '@/catalog';
import { APP_ENV_TOKEN, AppConfigService, parseEnv } from '@/config';

export interface LlmInvocationRecord {
  schemaName: string | undefined;
  messages: readonly LlmMessage[];
  temperature: number | undefined;
}

export type LlmMockHandler = (invocation: LlmInvocationRecord) => unknown;

export interface RecordedHttpRequest {
  url: URL;
  query: string;
}

export interface PlaylistsE2eHarness {
  readonly app: INestApplication<App>;
  readonly llmInvocations: readonly LlmInvocationRecord[];
  readonly deezerRequests: readonly RecordedHttpRequest[];
  readonly itunesRequests: readonly RecordedHttpRequest[];
  setLlmHandler(handler: LlmMockHandler): void;
  setDeezerHandler(handler: FetchLike): void;
  setItunesHandler(handler: FetchLike): void;
  reset(): void;
  close(): Promise<void>;
}

const INITIAL_VIRTUAL_NOW_MS = 1_700_000_000_000;
const ITUNES_RESET_ADVANCE_MS = 120_000;

function toRequestUrl(input: string | URL): URL {
  return input instanceof URL ? input : new URL(input);
}

const defaultLlmHandler: LlmMockHandler = (invocation) => {
  throw new Error(`No LLM mock handler configured for schema ${String(invocation.schemaName)}`);
};

const defaultDeezerHandler: FetchLike = (input) => {
  throw new Error(`No Deezer mock handler configured for ${toRequestUrl(input).href}`);
};

const defaultItunesHandler: FetchLike = (input) => {
  throw new Error(`No iTunes mock handler configured for ${toRequestUrl(input).href}`);
};

function createOfflineBoundariesModule(providers: {
  geminiChatModelFactory: GeminiChatModelFactory;
  geminiBudgetNow: NowLike;
  deezerFetch: FetchLike;
  deezerNow: NowLike;
  itunesFetch: FetchLike;
  itunesNow: NowLike;
}) {
  @Global()
  @Module({
    providers: [
      {
        provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN,
        useValue: providers.geminiChatModelFactory,
      },
      { provide: GEMINI_BUDGET_NOW_TOKEN, useValue: providers.geminiBudgetNow },
      { provide: DEEZER_FETCH_TOKEN, useValue: providers.deezerFetch },
      { provide: DEEZER_NOW_TOKEN, useValue: providers.deezerNow },
      { provide: ITUNES_FETCH_TOKEN, useValue: providers.itunesFetch },
      { provide: ITUNES_NOW_TOKEN, useValue: providers.itunesNow },
    ],
    exports: [
      GEMINI_CHAT_MODEL_FACTORY_TOKEN,
      GEMINI_BUDGET_NOW_TOKEN,
      DEEZER_FETCH_TOKEN,
      DEEZER_NOW_TOKEN,
      ITUNES_FETCH_TOKEN,
      ITUNES_NOW_TOKEN,
    ],
  })
  class OfflineBoundariesModule {}

  return OfflineBoundariesModule;
}

export async function createPlaylistsE2eHarness(): Promise<PlaylistsE2eHarness> {
  const llmInvocations: LlmInvocationRecord[] = [];
  const deezerRequests: RecordedHttpRequest[] = [];
  const itunesRequests: RecordedHttpRequest[] = [];

  let currentLlmHandler: LlmMockHandler = defaultLlmHandler;
  let currentDeezerHandler: FetchLike = defaultDeezerHandler;
  let currentItunesHandler: FetchLike = defaultItunesHandler;
  let virtualNowMs = INITIAL_VIRTUAL_NOW_MS;

  const geminiChatModelFactory: GeminiChatModelFactory = (config) => ({
    withStructuredOutput(_schema, options) {
      return {
        async invoke(input) {
          const record: LlmInvocationRecord = {
            schemaName: options?.name,
            messages: input.map(({ role, content }) => ({ role, content })),
            temperature: config.temperature,
          };
          llmInvocations.push(record);
          return await currentLlmHandler(record);
        },
      };
    },
  });

  const deezerFetch: FetchLike = (input, init) => {
    const url = toRequestUrl(input);
    deezerRequests.push({
      url,
      query: url.searchParams.get('q') ?? '',
    });
    return currentDeezerHandler(input, init);
  };

  const itunesFetch: FetchLike = (input, init) => {
    const url = toRequestUrl(input);
    itunesRequests.push({
      url,
      query: url.searchParams.get('term') ?? '',
    });
    return currentItunesHandler(input, init);
  };

  const virtualNow: NowLike = () => virtualNowMs;

  const OfflineBoundariesModule = createOfflineBoundariesModule({
    geminiChatModelFactory,
    geminiBudgetNow: virtualNow,
    deezerFetch,
    deezerNow: virtualNow,
    itunesFetch,
    itunesNow: virtualNow,
  });

  const moduleRef = await Test.createTestingModule({
    imports: [OfflineBoundariesModule, AppModule],
  })
    .overrideProvider(APP_ENV_TOKEN)
    .useValue(
      parseEnv({
        NODE_ENV: 'test',
        GEMINI_API_KEY: 'test-offline-gemini-key',
        LANGSMITH_TRACING: 'false',
        RATE_LIMIT_MAX: '100',
        CATALOG_CONCURRENCY: '5',
        HTTP_TIMEOUT_MS: '5000',
        REQUEST_TIMEOUT_MS: '15000',
      }),
    )
    .compile();

  const app: INestApplication<App> = moduleRef.createNestApplication();
  configureApp(app, app.get(AppConfigService));
  await app.init();

  return {
    app,
    llmInvocations,
    deezerRequests,
    itunesRequests,
    setLlmHandler(handler: LlmMockHandler): void {
      currentLlmHandler = handler;
    },
    setDeezerHandler(handler: FetchLike): void {
      currentDeezerHandler = handler;
    },
    setItunesHandler(handler: FetchLike): void {
      currentItunesHandler = handler;
    },
    reset(): void {
      llmInvocations.length = 0;
      deezerRequests.length = 0;
      itunesRequests.length = 0;
      currentLlmHandler = defaultLlmHandler;
      currentDeezerHandler = defaultDeezerHandler;
      currentItunesHandler = defaultItunesHandler;
      virtualNowMs += ITUNES_RESET_ADVANCE_MS;
    },
    async close(): Promise<void> {
      await app.close();
    },
  };
}
