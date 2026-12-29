# Design — 026-evals-reliability-and-parity

La instrumentación reside en `src/evals/`. El endpoint HTTP y la suite comparten el control del plazo en `src/agent/graph-deadline.ts`. Se conserva el contrato HTTP, incluidos los DTO, los códigos de error y OpenAPI. No se añaden dependencias ni se modifica la deduplicación.

## 1. Conteo de intentos Gemini (#108, CA-1 y CA-2)

`eval-playlists.cli.ts` obtiene el proveedor de NestJS y llama a `createTrackingLlmProvider(provider)`. Construye `PlaylistGraphRunner` con `tracked.provider` y entrega el mismo `tracked` a `runPlaylistEvalSuite` como `llmCallTracker`. El contador aumenta justo antes de delegar en `generateStructured`, incluso si la llamada lanza una excepción. Un fallo previo a esa delegación consume cero intentos.

```ts
// src/evals/eval-runner.ts
export interface EvalLlmCallTracker {
  runInCase?<T>(run: () => T): T;
  getCallCount(): number;
  reset(): void;
}

export interface TrackedLlmProvider extends EvalLlmCallTracker {
  provider: LlmProvider;
}

export function createTrackingLlmProvider(provider: LlmProvider): TrackedLlmProvider;
export type EvalGraphExecutor = GraphDeadlineExecutor;
```

Cada ejecución de `runInCase` abre un contexto de `AsyncLocalStorage` con su propio contador en cero. La ejecución del grafo y la lectura del contador ocurren en ese contexto. Al cerrar el caso, `executeCase` guarda el valor numérico observado. Si una continuación del grafo llama al proveedor después de `REQUEST_TIMEOUT`, sigue vinculada al contexto anterior. Esa llamada queda fuera del resultado ya cerrado y del siguiente caso. Fuera de la suite, el proveedor conserva un contador independiente. Para contadores externos que solo implementan `reset` y `getCallCount`, la suite invoca `reset` antes de cada ejecución.

| Fuente disponible al cierre | `metrics.llmCalls` |
| --- | --- |
| Contador instrumentado, con éxito o error | `getCallCount()`, incluido `0` |
| Sin contador, con estado | `state.metrics.llmCalls` |
| Sin contador ni estado | `null` |

`evaluatePlaylistCase(evalCase, state, { llmCalls })` usa el conteo observado. Si se omite, toma el del estado o `null`. Con estado válido, `evaluateLlmBudget` otorga 1 punto por una llamada y 0,5 por dos. Con `state === null`, el caso tiene `overallScore: 0` y `scores.llmBudget` devuelve `score: 0` y `passed: false`. Los detalles distinguen `unknown calls (provider telemetry unavailable)`, `0 calls (out of budget)`, `1 call (case failed)` y `2 calls (case failed)`.

El reporte cuenta los casos con valor desconocido en `unknownLlmCallCases`. Si hay alguno, `totalLlmCalls` vale `null` y `formatEvalSummary` muestra `LLM calls: unknown` junto al número de casos desconocidos. Si todos los conteos están disponibles, el total es la suma de los intentos, incluidos los casos fallidos.

## 2. Plazo global compartido (#119, CA-3 y CA-4)

`PlaylistsService.generate` y `executeCase` delegan en `runPlaylistGraphWithDeadline(executor, prompt, { timeoutMs, signal, now, runOptions })`. El ejecutor implementa `GraphDeadlineExecutor.run(prompt, options?: PlaylistGraphRunOptions)`. HTTP toma `timeoutMs` de `config.requestTimeoutMs` y pasa la señal del cliente. La suite usa `requestTimeoutMs`, el reloj inyectable `now` y las opciones de trazas `callbacks`, `tags`, `metadata` y `runName`.

| Configuración | `requestTimeoutMs` del reporte | `deadlineMode` |
| --- | --- | --- |
| Librería sin valor explícito | `DEFAULT_REQUEST_TIMEOUT_MS` (25 000 ms) | `enforced` |
| CLI sin flags de plazo | `config.requestTimeoutMs` | `enforced` |
| CLI con `--timeout-ms <ms>` | Entero de 1000 a 2147483647 | `enforced` |
| CLI con `--no-timeout` o librería con `requestTimeoutMs: null` | `null` | `unlimited` |

Los dos flags son excluyentes. La librería valida enteros de 1 a 2147483647 con `validateRequestTimeout`. El resumen indica `Deadline: 25000ms` o `Deadline: unlimited`, según corresponda.

1. Si la señal externa ya está abortada, el helper lanza `AbortError`. Con `timeoutMs: null` pasa las opciones y la señal disponible directamente al ejecutor, sin temporizador ni `deadlineAtMs`.
2. Con plazo activo calcula `deadlineAtMs = now() + timeoutMs` y combina las opciones con la señal de un `AbortController` interno. El nodo `fill_gaps` puede omitir el reintento con `retryOutcome: 'skipped_budget'` si el tiempo restante resulta insuficiente.
3. La ejecución compite con la cancelación mediante `Promise.race`. El vencimiento rechaza con `DomainException` de código `REQUEST_TIMEOUT` (504) antes de abortar el grafo. La desconexión del cliente genera `AbortError`. Se manejan rechazos tardíos y se limpian el temporizador y el listener en `finally`.
4. La suite registra `status: 'error'` y `errorCode: 'REQUEST_TIMEOUT'` y continúa con el siguiente caso. El cierre de trazas se intenta al finalizar la suite y un error de LangSmith permite guardar el reporte local.

## 3. Huella y compatibilidad (#121, CA-5 y CA-6)

`computeEvalCaseFingerprint` en `dataset.ts` selecciona `id`, `prompt`, `language`, `moodTags` y `expected`. La descripción es opcional y se excluye de la huella. La serialización JSON ordena recursivamente las claves de objetos, omite propiedades `undefined` y conserva el orden de los arrays. El SHA-256 se guarda en `EvalCaseResult.caseFingerprint` como 64 dígitos hexadecimales en minúsculas, incluso en casos fallidos.

`compareEvalReports(baseline, candidate, options?)` empareja por `caseId` y conserva el orden del primer reporte. Los casos exclusivos aparecen en `onlyInBaseline` o `onlyInCandidate`. Para cada par común, aplica la primera regla que corresponda.

| Condición | `compatibility` |
| --- | --- |
| Cambió el prompt o el idioma | `modified` |
| Ambas huellas existen | `compatible` si coinciden, `modified` si difieren |
| Falta una sola huella o faltan ambas y cambió la versión | `unverified` |
| Sin huellas y con la misma versión, prompt e idioma | `compatible` |

En el último caso, los reportes heredados carecen de información para verificar cambios en `expected` o `moodTags`.

`compatibleCaseCount` e `incompatibleCaseIds` reflejan la clasificación. Solo se agregan los pares con `includedInAverage: true`, por defecto los compatibles. La opción `includeIncompatible: true` incluye todos los pares y activa `includedIncompatibleInAverage` si se incorporó algún incompatible. `parseCompareCliArgs` admite `--include-incompatible` una vez junto a dos rutas posicionales. Sin pares incluidos, `aggregateEvalScores([])` devuelve ceros y `formatComparisonReport` omite los promedios globales.

Las advertencias de `EvalComparisonWarning` se imprimen como `Warning [code]` en el siguiente orden. Las que afectan a casos concretos incluyen `caseIds`.

| Código | Condición |
| --- | --- |
| `dataset_version_mismatch` | Difieren las versiones del dataset |
| `case_definition_changed` | Hay pares modificados |
| `missing_fingerprint_version_mismatch` | Hay pares sin verificar y versiones distintas |
| `missing_fingerprint` | Hay pares sin verificar y versiones iguales |
| `no_common_cases` | No hay pares comunes |
| `no_compatible_cases` | Hay pares comunes pero ninguno entra en el promedio |

## Compatibilidad del reporte v1

`eval.types.ts` declara los campos siguientes. `evalReportSchema` en `eval-compare.ts` valida los conteos como enteros no negativos cuando son numéricos. `parseEvalReport` aplica el valor predeterminado de `unknownLlmCallCases` y conserva la ausencia de los demás campos opcionales en reportes heredados.

| Campo | Tipo | Al generar o leer el reporte |
| --- | --- | --- |
| `cases[].caseFingerprint` | `string` opcional | Siempre presente en nuevas ejecuciones |
| `cases[].metrics.llmCalls` | `number \| null` | Intentos observados o desconocidos |
| `totalLlmCalls` | `number \| null` | Total exacto o desconocido |
| `unknownLlmCallCases` | `number` opcional | Se genera siempre y se asume 0 si falta al leer |
| `deadlineMode` | `'enforced' \| 'unlimited'` opcional | Se genera siempre |
| `requestTimeoutMs` | `number \| null` opcional | Presupuesto aplicado o límite desactivado |

## Pruebas offline

- `evaluators.spec.ts` verifica los detalles de presupuesto con estado nulo y conteos 0, 1, 2 o desconocido.
- `eval-runner.spec.ts` cubre el conteo en el proveedor, fallos, trazas, totales y lectura de reportes heredados.
- `eval-deadline-parity.spec.ts` compara éxito, omisión de reintento y vencimiento en HTTP y evals con reloj controlado. También libera una llamada tardía del primer caso durante el segundo y comprueba que cada caso registra solo su intento al cierre.
- `eval-compare.spec.ts` cubre el JSON canónico, cambios de etiquetas, exclusión de incompatibles y advertencias.
- `eval-cli.spec.ts` cubre flags, resumen, comparación y separación de los puntos de entrada CLI.
- Se conservan las pruebas de `PlaylistsService` y los E2E existentes de resiliencia y OpenAPI. Las pruebas usan dobles locales para los servicios externos.
