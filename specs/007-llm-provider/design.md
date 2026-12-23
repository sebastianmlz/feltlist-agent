# Design — 007-llm-provider

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/006-agent-state-schemas/`, `#67`, `#79` y Engram (el implementador no tiene acceso a Engram):

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`):** Node.js 22+, NestJS v11 CommonJS (`module: "commonjs"`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, Vitest v4 + SWC, `@langchain/core ^1.5.7`, `@langchain/langgraph ^1.8.2` y `zod ^4.6.7`. Nunca leer `process.env` fuera de `src/config/`. Nunca editar `pnpm-lock.yaml` a mano (usar `pnpm add`).
- **Configuración existente (`src/config/app-config.service.ts`, `src/config/env.schema.ts`):**
  - `AppConfigService` expone `geminiApiKey` (default `''` en `development`/`test`, obligatorio en `production`), `geminiModel` (default `'gemini-3.5-flash-lite'`) y `httpTimeoutMs` (default `8000`, rango `1000..60000`).
  - No se añaden nuevas variables de entorno en esta feature; el presupuesto de timeout end-to-end se gestionará en `#71` aprovechando `timeoutMs` y `signal` opcionales por llamada.
- **Errores unificados (`src/common/errors.ts`, `src/common/http-exception.filter.ts`):**
  - `ERROR_CODES` ya contiene `'LLM_QUOTA_EXCEEDED'` y `'LLM_UNAVAILABLE'`.
  - `HttpExceptionFilter` serializa `DomainException` conservando `status`, `code`, `message` y `details` directo al cliente HTTP; por eso `DomainException.message` y `details` jamás deben exponer `geminiApiKey`, headers, stack traces ni prompts.
  - Convención confirmada de status HTTP: `429` (`HttpStatus.TOO_MANY_REQUESTS`) para `LLM_QUOTA_EXCEEDED`, `504` (`HttpStatus.GATEWAY_TIMEOUT`) para timeout/abort con código `LLM_UNAVAILABLE`, y `503` (`HttpStatus.SERVICE_UNAVAILABLE`) para salida inválida, clave faltante y resto de fallos con código `LLM_UNAVAILABLE`.
- **Interacción crítica con `src/agent/schemas.ts` (`#79`):**
  - Los esquemas exportados (`planAndProposeOutputSchema`, `fillGapsOutputSchema`, `parsedConstraintsSchema`) son `z.strictObject(...)` sin `.transform()` para garantizar compatibilidad con `z.toJSONSchema()`.
  - Los helpers `parsePlanAndProposeOutput`, `parseFillGapsOutput` y `parseParsedConstraints` reparan defectos menores del LLM antes de validar (quitan llaves extra, recortan `title`/`moodSummary`/`reason`, descartan pistas inválidas si quedan válidas, ajustan objetivos al rango) y normalizan `null`/arreglos opcionales vacíos a `undefined`, lanzando `AgentSchemaError` solo si el payload sigue sin servir.
  - En `@langchain/core ^1.5.7`, `BaseLanguageModel.withStructuredOutput(schema)` valida internamente con Zod cuando recibe un esquema Zod, pero **omite la validación Zod interna cuando recibe un JSON Schema plano** (`Record<string, unknown>`). Por ello `GeminiLlmProvider` **debe** pasar el JSON Schema generado por `toGeminiJsonSchema(request.schema)` a `withStructuredOutput`, y validar el resultado crudo después con `request.parse(raw)` (o `request.schema.safeParse(raw)` si no se pasó `parse`).
  - Pendiente de `#79` incluido en esta feature: `pickKnownKeys` en `src/agent/schemas.ts` usa `key in schema.shape`; cambiar a `Object.hasOwn(schema.shape, key)` evita copiar propiedades heredadas de `Object.prototype` como `toString` o `constructor`.
- **Patrón de DI offline del repo (`src/catalog/deezer.client.ts`, `src/catalog/itunes.client.ts`):**
  - Tokens simbólicos (`Symbol(...)`) y dependencias opcionales inyectables con `@Optional() @Inject(TOKEN)` para sustituir la frontera de I/O en tests unitarios e integración NestJS sin monkey-patching de módulos.
- **Presupuesto del free tier de Gemini (`docs/architecture.md`, `#67`):**
  - `AsyncCaller` de `@langchain/core` tiene `maxRetries: 6` por defecto. `GeminiLlmProvider` debe forzar explícitamente `maxRetries: 0` tanto al construir `ChatGoogleGenerativeAI` como al invocar el runnable estructurado, garantizando 1 petición por llamada.
- **Frontera con `#11`, `#14` y `#69`:**
  - `#67` define y exporta `LlmProvider`, `LLM_PROVIDER_TOKEN`, `GeminiLlmProvider`, `toGeminiJsonSchema`, `validateStructuredOutput` y `mapLlmError` desde `src/agent/index.ts`.
  - `#11` (`plan_and_propose`) y `#14` (`fill_gaps`) inyectarán `@Inject(LLM_PROVIDER_TOKEN)` y llamarán `generateStructured({ systemPrompt, userPrompt, schema: planAndProposeOutputSchema, schemaName: 'PlanAndProposeOutput', parse: parsePlanAndProposeOutput, ... })`.
  - `#69` registrará `AgentModule` en `AppModule` con `{ provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider }`.

## Decisiones de diseño

- **Unión discriminada `LlmStructuredRequest<T>` para inferencia estricta con o sin `parse` (decisión confirmada):**
  - `planAndProposeOutputSchema` produce `RawPlanAndProposeOutput` (campos opcionales `T | null | undefined`), mientras que `parsePlanAndProposeOutput` devuelve `PlanAndProposeOutput` (sin `null`).
  - Modelar `LlmStructuredRequest<T>` como unión discriminada (`LlmStructuredRequestWithSchema<T> | LlmStructuredRequestWithParser<T>`) permite inferir automáticamente `Promise<z.infer<typeof schema>>` cuando no se pasa `parse`, y `Promise<ReturnType<typeof parse>>` cuando se pasa un parser tolerante.
- **Paso de JSON Schema normalizado (`toGeminiJsonSchema`) a `withStructuredOutput` (decisión confirmada):**
  - Evita que LangChain ejecute validación Zod estricta antes de `parse*` (lo que desperdiciaría llamadas a Gemini por defectos menores reparables como un `reason` de 205 caracteres o una llave extra).
  - Elimina `$schema` y `additionalProperties`, y transforma uniones nullable de Zod v4 (`anyOf: [T, { type: 'null' }]` o `type: [T, 'null']`) en `{ ...T, nullable: true }` para máxima compatibilidad con el esquema de respuesta / function calling de Gemini.
  - La validación real ocurre siempre en nuestro código (`validateStructuredOutput`), garantizando CA-1 tanto con `parse` personalizado como con cualquier esquema Zod arbitrario.
- **Construcción perezosa del modelo + factory inyectable (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`):**
  - El constructor de `GeminiLlmProvider` no instancia `ChatGoogleGenerativeAI` ni exige `geminiApiKey` no vacía, evitando fallos al arrancar `Test.createTestingModule` o `AppModule` en `test`/`development` sin secretos.
  - En tiempo de ejecución, `GeminiLlmProvider` valida precondiciones locales (`userPrompt`, `geminiApiKey`, `signal?.aborted`) antes de crear/obtener el modelo cacheado por clave de temperatura (`temperature ?? 'default'`) a través de la factory inyectada (por defecto `defaultGeminiChatModelFactory`).
  - La caché de modelos por temperatura evita reconstruir instancias de `ChatGoogleGenerativeAI` entre llamadas mientras soporta distintas temperaturas si un nodo las requiere.
- **Timeout y `AbortSignal` con carrera determinista y limpieza garantizada:**
  - Combina el `timeoutMs` efectivo (`request.timeoutMs` finito `> 0`, o `this.config.httpTimeoutMs`) y un `request.signal` externo opcional en un `AbortController` interno.
  - Ejecuta `Promise.race` entre `structuredModel.invoke(messages, { signal: controller.signal, maxRetries: 0 })` y una promesa de abort/timeout, neutralizando rechazos tardíos de la promesa perdedora y limpiando siempre `clearTimeout` + `removeEventListener` en `finally`.
- **Clasificación de errores centralizada y recursiva en `mapLlmError`:**
  - Inspecciona el error y su cadena `cause` (con profundidad acotada a `5` para evitar ciclos) buscando señales de cuota (`429`, `RESOURCE_EXHAUSTED`, mensajes de cuota/rate limit), señales de timeout/abort (`timedOut`, `aborted`, `AbortError`, `TimeoutError`, `ETIMEDOUT`, `DEADLINE_EXCEEDED`, `408`/`504`) y señales de salida inválida (`AgentSchemaError`, `ZodError`, `SyntaxError`, `OutputParserException`).
  - Extrae `retryAfterSec` únicamente cuando es un entero finito positivo válido (de cabeceras HTTP `retry-after` o `retryDelay` estilo `"30s"`).

## Contratos e interfaces

### Módulos y archivos

- `src/agent/llm.types.ts` — Tokens DI, interfaz `LlmProvider`, tipos de mensajes/request y contratos mockeables del modelo de chat.
- `src/agent/llm.errors.ts` — Helpers puros `toGeminiJsonSchema`, `validateStructuredOutput` y `mapLlmError` (más `LlmErrorContext` y constante `DEFAULT_LLM_SCHEMA_NAME`).
- `src/agent/llm.provider.ts` — `createGeminiChatModel`, `defaultGeminiChatModelFactory` y clase `@Injectable() GeminiLlmProvider implements LlmProvider`.
- `src/agent/schemas.ts` — Ajuste puntual en `pickKnownKeys` (`Object.hasOwn(schema.shape, key)`).
- `src/agent/index.ts` — Barrel actualizado re-exportando `./llm.types`, `./llm.errors` y `./llm.provider`.
- `package.json` y `pnpm-lock.yaml` — Incorporación de `@langchain/google-genai` vía `pnpm add @langchain/google-genai`.

### Contratos de tipos y tokens (`src/agent/llm.types.ts`)

```ts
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
  | LlmStructuredRequestWithSchema<T>
  | LlmStructuredRequestWithParser<T>;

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
  invoke(
    input: readonly LlmMessage[],
    options?: StructuredInvokeOptions,
  ): Promise<unknown>;
}

export interface ChatModelLike {
  withStructuredOutput(
    schema: Record<string, unknown>,
    config?: { name?: string },
  ): StructuredRunnableLike;
}

export type GeminiChatModelFactory = (config: GeminiChatModelFactoryConfig) => ChatModelLike;
```

### Contratos de helpers puros (`src/agent/llm.errors.ts`)

```ts
import type { z } from 'zod';
import type { DomainException } from '@/common';
import type { LlmStructuredRequest } from './llm.types';

export const DEFAULT_LLM_SCHEMA_NAME = 'structured_output';

export interface LlmErrorContext {
  timedOut?: boolean;
  aborted?: boolean;
  schemaName?: string;
}

export function toGeminiJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown>;

export function validateStructuredOutput<T>(
  raw: unknown,
  request: Pick<LlmStructuredRequest<T>, 'schema' | 'parse'>,
): T;

export function mapLlmError(error: unknown, context?: LlmErrorContext): DomainException;
```

Contrato de comportamiento de `llm.errors.ts`:
- `toGeminiJsonSchema(schema)`:
  - Convierte `schema` mediante `z.toJSONSchema(schema)` (si `z.toJSONSchema` falla, propaga el error para que el proveedor lo mapee a `LLM_UNAVAILABLE` `503`).
  - Devuelve una copia nueva recursivamente normalizada sin propiedades `$schema` ni `additionalProperties`.
  - Colapsa uniones nullable de 2 ramas `anyOf: [branch, { type: 'null' }]` (en cualquier orden) en `{ ...normalize(branch), nullable: true }` preservando metadatos hermanos (p. ej. `description`), y colapsa `type: [T, 'null']` (en cualquier orden) en `{ type: T, nullable: true }`.
  - Recorre recursivamente objetos anidados (`properties`, `items`, `anyOf`, `oneOf`, `allOf`, `prefixItems`, `$defs`, `definitions`) sin mutar el resultado original.
- `validateStructuredOutput(raw, request)`:
  - Si `request.parse` está definido, retorna `request.parse(raw)` (permitiendo que `parsePlanAndProposeOutput` / `parseFillGapsOutput` reparen defectos menores o lancen `AgentSchemaError`).
  - Si `request.parse` es `undefined`, ejecuta `request.schema.safeParse(raw)`; si `result.success` es `false`, lanza `result.error` (`z.ZodError`); si es `true`, retorna `result.data`.
- `mapLlmError(error, context)`:
  - Si `error instanceof DomainException`, lo devuelve tal cual.
  - Si `error instanceof AgentSchemaError`, `error instanceof z.ZodError`, `error instanceof SyntaxError`, o su nombre/causa indica error de parseo (`OutputParserException`): devuelve `new DomainException('LLM_UNAVAILABLE', 'LLM returned invalid structured output', HttpStatus.SERVICE_UNAVAILABLE)`.
  - Si `context?.timedOut` o `context?.aborted` es `true`, o el error/causa corresponde a timeout/abort (`AbortError`, `TimeoutError`, códigos `ETIMEDOUT` / `DEADLINE_EXCEEDED` / `UND_ERR_*_TIMEOUT`, status `408` / `504`, o mensaje con `timeout` / `timed out` / `DEADLINE_EXCEEDED`): devuelve `new DomainException('LLM_UNAVAILABLE', 'LLM request timed out', HttpStatus.GATEWAY_TIMEOUT)`.
  - Si el error/causa corresponde a cuota / rate limit (status `429` en `status`, `statusCode`, `response?.status` o `error?.code`; estado/código/mensaje `RESOURCE_EXHAUSTED`; o mensaje con `\b429\b`, `too many requests`, `quota exceeded`, `rate limit`): devuelve `new DomainException('LLM_QUOTA_EXCEEDED', 'LLM quota exceeded', HttpStatus.TOO_MANY_REQUESTS, retryAfterSec ? { retryAfterSec } : undefined)`.
  - Para cualquier otro error (incluyendo valores no `Error`, fallos `400`/`401`/`403`/`500`/`502`/`503`, `ECONNREFUSED`, `ENOTFOUND`, fallos de `toGeminiJsonSchema`): devuelve `new DomainException('LLM_UNAVAILABLE', 'LLM provider is currently unavailable', HttpStatus.SERVICE_UNAVAILABLE)`.
  - Nunca incluye la API key, headers, prompts ni texto crudo del error externo en `message` ni en `details`.

### Contrato del proveedor Gemini (`src/agent/llm.provider.ts`)

```ts
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { AppConfigService } from '@/config';
import {
  GEMINI_CHAT_MODEL_FACTORY_TOKEN,
  type ChatModelLike,
  type GeminiChatModelFactory,
  type GeminiChatModelFactoryConfig,
  type LlmProvider,
  type LlmStructuredRequest,
} from './llm.types';

export function createGeminiChatModel(
  config: GeminiChatModelFactoryConfig,
): ChatGoogleGenerativeAI;

export const defaultGeminiChatModelFactory: GeminiChatModelFactory;

@Injectable()
export class GeminiLlmProvider implements LlmProvider {
  constructor(
    @Inject(AppConfigService) config: AppConfigService,
    @Optional()
    @Inject(GEMINI_CHAT_MODEL_FACTORY_TOKEN)
    modelFactory?: GeminiChatModelFactory,
  );

  generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T>;
}
```

Contrato de comportamiento de `GeminiLlmProvider`:
- `createGeminiChatModel(config)`: construye `new ChatGoogleGenerativeAI({ apiKey: config.apiKey, model: config.model, maxRetries: 0, ...(config.temperature !== undefined ? { temperature: config.temperature } : {}) })`.
- `defaultGeminiChatModelFactory(config)`: usa `createGeminiChatModel(config)` y envuelve `withStructuredOutput(schema, options)` retornando un `StructuredRunnableLike` que delega `invoke(input, invokeOptions)` pasando `[...input]` y `invokeOptions`.
- `GeminiLlmProvider`:
  - El constructor **no** valida `geminiApiKey` ni invoca `modelFactory` (boot 100% seguro sin secretos).
  - En `generateStructured(request)`:
    1. Recorta `request.userPrompt`; si queda vacío, lanza `DomainException('LLM_UNAVAILABLE', 'LLM prompt must not be empty', HttpStatus.SERVICE_UNAVAILABLE)` sin llamar al modelo.
    2. Verifica `this.config.geminiApiKey.trim()`; si está vacío, lanza `DomainException('LLM_UNAVAILABLE', 'Gemini API key is not configured', HttpStatus.SERVICE_UNAVAILABLE)` sin llamar al modelo.
    3. Si `request.signal?.aborted` es `true`, lanza `DomainException('LLM_UNAVAILABLE', 'LLM request timed out', HttpStatus.GATEWAY_TIMEOUT)` sin llamar al modelo.
    4. Construye `messages: LlmMessage[]`: agrega `{ role: 'system', content: systemPrompt.trim() }` solo si `systemPrompt?.trim()` no está vacío, y luego `{ role: 'user', content: userPrompt.trim() }`.
    5. Convierte el esquema vía `toGeminiJsonSchema(request.schema)` y resuelve `schemaName = request.schemaName?.trim() || DEFAULT_LLM_SCHEMA_NAME` (si falla la conversión, mapea vía `mapLlmError` con `0` llamadas a Gemini).
    6. Obtiene o crea (y cachea por clave de temperatura: número finito normalizado o `'default'`) el `ChatModelLike` llamando a `modelFactory({ apiKey, model: this.config.geminiModel, maxRetries: 0, ...(temperature válido ? { temperature } : {}) })`.
    7. Obtiene `structuredModel = chatModel.withStructuredOutput(jsonSchema, { name: schemaName })`.
    8. Calcula `delay = request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? Math.trunc(request.timeoutMs) : this.config.httpTimeoutMs`.
    9. Crea un `AbortController` interno, conecta `request.signal` (si existe) y un `setTimeout(..., delay)` que marca `timedOut = true` y aborta el controller; ejecuta `Promise.race([structuredModel.invoke(messages, { signal: controller.signal, maxRetries: 0 }), abortPromise])` asegurando que un rechazo tardío de `invoke` no dispare *unhandled rejection* y limpiando timer + listener en `finally`.
    10. Valida el resultado crudo con `validateStructuredOutput(raw, request)` y lo devuelve.
    11. Cualquier error capturado se traduce con `mapLlmError(error, { timedOut, aborted: Boolean(request.signal?.aborted), schemaName })` y se relanza.

### Códigos de error

| Condición | `DomainException.code` | HTTP Status | `details` |
| --- | --- | :-: | --- |
| Cuota / HTTP 429 / `RESOURCE_EXHAUSTED` | `LLM_QUOTA_EXCEEDED` | `429` | `{ retryAfterSec }` solo si es entero positivo válido; si no, omitido |
| Timeout (`timeoutMs` / `httpTimeoutMs`) o `AbortSignal` | `LLM_UNAVAILABLE` | `504` | omitido |
| Salida inválida (`AgentSchemaError`, `ZodError`, `null`, JSON inválido) | `LLM_UNAVAILABLE` | `503` | omitido |
| API key vacía, prompt vacío, esquema no serializable, 401/403/5xx, error de red/SDK | `LLM_UNAVAILABLE` | `503` | omitido |

No se modifican `ERROR_CODES` ni `HttpExceptionFilter`.

## Pruebas

Todas las pruebas son 100% offline con fixtures musicales realistas (`Daft Punk - Instant Crush`, `Tame Impala - Let It Happen`, `Soda Stereo - De Música Ligera`), cubriendo pares positivos y negativos/opuestos:

### 1. Helpers puros (`src/agent/llm.errors.spec.ts` — CA-1, CA-2, CA-4)

- **`toGeminiJsonSchema`:**
  - Convierte `planAndProposeOutputSchema` y `fillGapsOutputSchema` sin lanzar error; el resultado no contiene `$schema` ni `additionalProperties` en ningún nivel; `constraints.targetDurationSec`, `constraints.targetTrackCount`, `constraints.seedArtists` y `constraints.excludedArtists` quedan con `nullable: true` y sin `anyOf`; conserva `type`, `required`, `enum`, `minimum`/`maximum`, `minItems`/`maxItems`.
  - Convierte un esquema simple con `z.object` / `z.array` / `z.boolean` y un esquema con `anyOf` invertido (`[{ type: 'null' }, { type: 'string' }]`).
  - Caso negativo: lanza error cuando el esquema contiene `.transform()` (no representable en JSON Schema).
- **`validateStructuredOutput`:**
  - Sin `parse`: valida contra `request.schema` (recorta strings si el esquema tiene `.trim()`) y devuelve datos tipados; ante payload inválido lanza `z.ZodError`.
  - Con `parse: parsePlanAndProposeOutput`: repara defectos menores (llave extra, `reason` > 200 caracteres, `targetDurationSec: null` → `undefined`) y devuelve `PlanAndProposeOutput` normalizado; ante payload inutilizable (`proposedTracks: []`) lanza `AgentSchemaError`.
- **`mapLlmError`:**
  - Reenvía una `DomainException` existente sin alterarla (idempotencia).
  - Mapea cuota a `LLM_QUOTA_EXCEEDED` (`429`): objeto `{ status: 429 }`, `{ statusCode: 429 }`, `{ response: { status: 429, headers: { 'retry-after': '45' } } }` (verificando `details: { retryAfterSec: 45 }`), `{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }`, `new Error('[GoogleGenerativeAI Error]: [429 Too Many Requests] Quota exceeded')`, y error de cuota envuelto en `new Error('outer', { cause: { status: 429 } })`.
  - Caso opuesto de `retryAfterSec`: cabeceras inválidas (`'abc'`, `'0'`, `'-5'`) no se exponen en `details`.
  - Mapea timeout/abort a `LLM_UNAVAILABLE` (`504`): `{ timedOut: true }`, `{ aborted: true }`, `DOMException('Aborted', 'AbortError')`, `Error` con `name: 'TimeoutError'`, `{ code: 'ETIMEDOUT' }`, `{ status: 504 }`, `new Error('DEADLINE_EXCEEDED')`.
  - Mapea salida inválida a `LLM_UNAVAILABLE` (`503`): `AgentSchemaError`, `z.ZodError`, `SyntaxError('Unexpected token')`, error con `name: 'OutputParserException'`.
  - Mapea otros fallos a `LLM_UNAVAILABLE` (`503`): `401` API key inválida, `403`, `500`, `503`, `ECONNREFUSED`, valor primitivo (`'boom'`), garantizando que ninguna API key ficticia ni texto sensible del error original aparezca en `exception.message` ni en `exception.details`.

### 2. Proveedor `GeminiLlmProvider` (`src/agent/llm.provider.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Camino feliz con Zod directo (CA-1, CA-3):** pasa esquema Zod custom sin `parse`, verifica que `modelFactory` recibe `{ apiKey, model, maxRetries: 0 }`, que `withStructuredOutput` recibe el JSON Schema (no la instancia Zod) y `{ name: 'CustomPlan' }`, que `invoke` recibe `[{ role: 'system', ... }, { role: 'user', ... }]` y `{ signal, maxRetries: 0 }`, se llama exactamente `1` vez, y devuelve el objeto validado.
- **Camino feliz con `parsePlanAndProposeOutput` y `parseFillGapsOutput` (CA-1):** devuelve un payload crudo realista con defectos menores (llave extra `debugNote`, `reason` de 240 caracteres, `targetDurationSec: null`, `seedArtists: []`) y verifica que `GeminiLlmProvider` NO falla por pre-validación y entrega `PlanAndProposeOutput` reparado y normalizado en `1` sola llamada.
- **Sin `systemPrompt` y con `temperature` (CA-1):** omite el mensaje `system` cuando `systemPrompt` falta o es solo espacios; pasa `temperature` a `modelFactory` y reutiliza el modelo cacheado para llamadas con la misma temperatura, creando otra instancia solo si cambia `temperature`.
- **Cero reintentos ocultos en fallos (CA-2, CA-3):** ante `429` (`LLM_QUOTA_EXCEEDED` `429`), error `500` (`LLM_UNAVAILABLE` `503`), payload inválido que falla `parsePlanAndProposeOutput` (`LLM_UNAVAILABLE` `503`) y payload inválido que falla `schema.safeParse` (`LLM_UNAVAILABLE` `503`), verifica que `invoke` fue llamado exactamente `1` vez (`toHaveBeenCalledTimes(1)`).
- **Timeout efectivo y promesa colgada (CA-2, CA-3):** usando fake timers (`vi.useFakeTimers()`) o timeout corto determinista (`timeoutMs: 25`), cuando `invoke` nunca resuelve (ignorando `signal`), `generateStructured` rechaza con `DomainException('LLM_UNAVAILABLE', ..., 504)`, aborta el `signal` entregado a `invoke`, realiza exactamente `1` llamada y no produce *unhandled rejections*. También prueba fallback a `AppConfigService.httpTimeoutMs` cuando `timeoutMs` es inválido (`0`, `-10`, `NaN`).
- **Precondiciones con `0` llamadas a Gemini (CA-2, CA-3):** `geminiApiKey: ''` → `503` `LLM_UNAVAILABLE` con `0` llamadas a `modelFactory`/`invoke`; `userPrompt: '   '` → `503` `LLM_UNAVAILABLE` con `0` llamadas; `request.signal` ya abortado → `504` `LLM_UNAVAILABLE` con `0` llamadas; `request.signal` abortado en vuelo → `504` `LLM_UNAVAILABLE` abortando el `signal` interno.
- **Construcción real offline de `createGeminiChatModel` (CA-3, CA-4):** invoca `createGeminiChatModel({ apiKey: 'test-key-offline', model: 'gemini-3.5-flash-lite', maxRetries: 0, temperature: 0.3 })` sin hacer llamadas de red y verifica `model`, `maxRetries === 0` y `temperature === 0.3`.

### 3. Regresión `pickKnownKeys`, barrel e integración DI NestJS (`src/agent/schemas.spec.ts`, `src/agent/llm.provider.di.spec.ts` — CA-1, CA-3, CA-4)

- **`src/agent/schemas.spec.ts`:** añade caso donde el payload crudo incluye llaves heredadas de `Object.prototype` (`toString: 'extra'`, `constructor: 'extra'`) tanto en raíz como en `constraints` y en un elemento de `proposedTracks`, comprobando que `parsePlanAndProposeOutput` y `parseFillGapsOutput` las descartan limpiamente sin lanzar `AgentSchemaError`.
- **`src/agent/llm.provider.di.spec.ts`:**
  - Compila un módulo NestJS real (`Test.createTestingModule`) con `AppConfigModule` (`APP_ENV_TOKEN` de prueba) + `{ provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider }` + `{ provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN, useValue: fakeFactory }`, resuelve `LLM_PROVIDER_TOKEN` por DI y ejecuta una llamada estructurada completa 100% offline.
  - Compila otro módulo con `GEMINI_API_KEY: ''` y `NODE_ENV: 'test'` verificando que el módulo arranca sin error y falla controladamente con `LLM_UNAVAILABLE` (`503`) solo al invocar.
  - Verifica sustitución limpia de `LLM_PROVIDER_TOKEN` por un `LlmProvider` fake determinista (patrón que usarán `#11`, `#14` y `#69`).
  - Verifica todas las nuevas exportaciones del barrel `src/agent/index.ts`.

### Distribución de tests

- **Unitarios (`src/agent/llm.errors.spec.ts`):** cubre CA-1, CA-2 y CA-4.
- **Unitarios (`src/agent/llm.provider.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4.
- **Unitarios regresión (`src/agent/schemas.spec.ts`):** cubre CA-4 (fix `Object.hasOwn` en `pickKnownKeys`).
- **Integración DI offline (`src/agent/llm.provider.di.spec.ts`):** cubre CA-1, CA-3 y CA-4.
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para verificar ausencia de regresiones tras instalar `@langchain/google-genai`; no se agregan endpoints HTTP en esta feature (llegan en `#15`).
- **Mocks / Fakes:** `GEMINI_CHAT_MODEL_FACTORY_TOKEN` inyecta un `ChatModelLike` fake determinista en memoria, y `LLM_PROVIDER_TOKEN` se sustituye por un fake de `LlmProvider` en DI. **Nunca** realizar llamadas reales a Gemini, Deezer ni iTunes.
