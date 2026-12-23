# Tasks — 007-llm-provider

- Issue: #67
- Rama: `feat/007-llm-provider`

## Tareas

- [x] **T1 — Contratos `LlmProvider`, normalización JSON Schema para Gemini y mapeo de errores**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/agent/llm.types.ts`, `src/agent/llm.errors.ts`, `src/agent/llm.errors.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Crea `src/agent/llm.types.ts` con los tokens DI (`LLM_PROVIDER_TOKEN`, `GEMINI_CHAT_MODEL_FACTORY_TOKEN`), la interfaz `LlmProvider`, la unión discriminada `LlmStructuredRequest<T>` (con y sin `parse`), `LlmMessage` y las interfaces mockeables `ChatModelLike`, `StructuredRunnableLike` y `GeminiChatModelFactory`. Crea `src/agent/llm.errors.ts` con los helpers puros `toGeminiJsonSchema` (elimina `$schema` y `additionalProperties`, colapsa ramas `anyOf` / `type` nullable a `nullable: true`), `validateStructuredOutput` (ejecuta `request.parse(raw)` o `request.schema.safeParse(raw)`) y `mapLlmError` (mapea cuota/429/`RESOURCE_EXHAUSTED` → `LLM_QUOTA_EXCEEDED` `429` con `retryAfterSec` opcional, timeout/abort → `LLM_UNAVAILABLE` `504`, y salida inválida/otros fallos → `LLM_UNAVAILABLE` `503` sin filtrar secretos ni prompts). Añade `src/agent/llm.errors.spec.ts` cubriendo todos los casos positivos y negativos.

- [x] **T2 — Dependencia `@langchain/google-genai` e implementación de `GeminiLlmProvider`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `package.json`, `pnpm-lock.yaml`, `src/agent/llm.provider.ts`, `src/agent/llm.provider.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Instala `@langchain/google-genai` mediante `pnpm add @langchain/google-genai` (sin editar `pnpm-lock.yaml` a mano). Implementa `createGeminiChatModel`, `defaultGeminiChatModelFactory` y `@Injectable() GeminiLlmProvider` en `src/agent/llm.provider.ts` leyendo `geminiApiKey`, `geminiModel` y `httpTimeoutMs` de `AppConfigService`, forzando `maxRetries: 0` en construcción e invocación, pasando JSON Schema normalizado a `withStructuredOutput` sin pre-validación estricta de LangChain, validando con `validateStructuredOutput`, aplicando timeout + `AbortSignal` combinado con limpieza garantizada de timers/listeners, y traduciendo fallos con `mapLlmError`. Añade `src/agent/llm.provider.spec.ts` 100% offline cubriendo Zod directo, `parsePlanAndProposeOutput`/`parseFillGapsOutput` tolerante, cero reintentos ocultos en errores, precondiciones con 0 llamadas (`geminiApiKey` vacía, prompt vacío, `signal` abortado), timeout efectivo sobre promesas colgadas y construcción offline de `createGeminiChatModel`.

- [x] **T3 — Fix `Object.hasOwn` en `pickKnownKeys`, barrel `src/agent/index.ts` e integración DI offline**
  - `cubre:` CA-1, CA-3, CA-4
  - `archivos:` `src/agent/schemas.ts`, `src/agent/schemas.spec.ts`, `src/agent/index.ts`, `src/agent/llm.provider.di.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Corrige `pickKnownKeys` en `src/agent/schemas.ts` cambiando `key in schema.shape` por `Object.hasOwn(schema.shape, key)` y agrega prueba de regresión en `src/agent/schemas.spec.ts` verificando que llaves heredadas de `Object.prototype` (`toString`, `constructor`) se descartan sin fallar. Actualiza `src/agent/index.ts` re-exportando `./llm.types`, `./llm.errors` y `./llm.provider`. Añade `src/agent/llm.provider.di.spec.ts` validando resolución real por DI de `LLM_PROVIDER_TOKEN` con `AppConfigModule` y `GEMINI_CHAT_MODEL_FACTORY_TOKEN` fake, arranque seguro con `GEMINI_API_KEY` vacía en `test`, sustitución por fake de `LlmProvider`, y exportaciones del barrel.

- [x] **T4 — Cierre de Gate 2: precedencia de estado en `mapLlmError`, `Retry-After` insensible a mayúsculas y pruebas**
  - `cubre:` CA-2, CA-4
  - `archivos:` `src/agent/llm.errors.ts`, `src/agent/llm.errors.spec.ts`, `src/agent/llm.provider.spec.ts`, `src/agent/llm.provider.di.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (H1) En `mapLlmError` (`src/agent/llm.errors.ts`), evaluar primero los campos numéricos/estructurados de estado (`status`, `statusCode`, `response.status`, `code`) y priorizar cuota `429` explícita antes de los regex de mensaje de timeout (evitando que un `429` que mencione "timeout"/"deadline" salga como `504` o que "429 tokens" se mapee a cuota por error); dejar los regex de mensaje solo como respaldo. (O1) Buscar la cabecera `Retry-After` sin distinguir mayúsculas en objetos planos y aplicar `trim()` en `positiveSeconds`, con sus tests en `src/agent/llm.errors.spec.ts`. (O3) En `src/agent/llm.provider.spec.ts`, invocar `defaultGeminiChatModelFactory(...).withStructuredOutput(...)` offline para validar el wrapper sin red. (O4) En `src/agent/llm.provider.di.spec.ts`, reemplazar la función dummy `typeCheck` por `expectTypeOf` de Vitest.
