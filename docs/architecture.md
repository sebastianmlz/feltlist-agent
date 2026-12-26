# Arquitectura de `feltlist-agent`

## Objetivo

`feltlist-agent` es el backend agéntico de **FeltList** (v1.0.0 MVP, sin autenticación). Recibe un prompt libre de estado de ánimo / contexto en `POST /playlists/generate` y devuelve una playlist verificada con canciones reales (ISRC), portadas, collage, previews de 30 s y cumplimiento determinista de restricciones.

## Stack

- **Runtime & Framework:** NestJS (Node.js 22+, TypeScript estricto, `pnpm`).
- **Orquestación agéntica:** LangChain / LangGraph JS (`@langchain/langgraph`, `@langchain/google-genai`).
- **Validación:** Zod (configuración + structured output del LLM) y `class-validator` / DTOs con `@nestjs/swagger` (contrato HTTP + `openapi/openapi.json`).
- **Testing:** Vitest (unitarios) + Supertest (E2E offline con mocks deterministas).

## Grafo LangGraph JS (5 nodos + 1 reintento acotado)

Presupuesto diseñado para el **tier gratuito de Gemini** (~20 RPD / 5 RPM): **1 llamada al LLM** en el caso normal, **máximo 2** cuando faltan canciones o tiempo (`retryCount < 1`).

1. **`plan_and_propose` (LLM #1):**
   - Infiera restricciones del prompt (`targetDurationSec`, `targetTrackCount`, `allowExplicit`, `popularityBalance`, `moodTags`).
   - Propone título, `moodSummary` y candidatos con un **colchón de +40%** para absorber canciones no encontradas o filtradas, cada una con un `reason` breve.
2. **`resolve_catalog` (determinista, HTTP):**
   - Busca cada candidato en **Deezer Public API** (`GET /search?q=<artist> <title>&limit=3`, query plana sin comillas).
   - Aplica matching/normalización local en TS y deduplicación por `isrc` (que Deezer devuelve directo en `/search`).
   - Si falta `previewUrl` o `coverUrl`, consulta **iTunes Search API** como fallback estricto (protegido contra 429 / ~20 req/min).
3. **`validate_and_fit` (determinista, puro):**
   - Filtra estrictamente `explicit === true` cuando `allowExplicit === false`.
   - Ajusta por duración (`±5%`), cantidad exacta o rango por defecto (`10–15` tracks).
   - Balancea popularidad usando `rank` de Deezer.
   - Calcula si existen brechas (`missingTracks` o `missingDurationSec`).
4. **Arista condicional → `fill_gaps` (LLM #2, máx. 1 vez):**
   - Solo si hay brechas **y** `retryCount < 1`.
   - Pide canciones complementarias evitando las ya seleccionadas o fallidas, luego vuelve a `resolve_catalog` → `validate_and_fit`.
5. **`assemble_response` (determinista):**
   - Construye el contrato JSON final: `title`, `moodSummary`, `coverCollageUrls` (hasta 4 portadas únicas), `totalDurationSec`, `trackCount`, `constraintsApplied`, `attribution`, `metrics` y `tracks[]`.

## Reglas de negocio cerradas

- **Sin preview:** si ni Deezer ni iTunes tienen preview de 30 s, la canción se conserva marcada (`previewUrl: null`, `previewSource: "none"`).
- **Duración vs cantidad:**
  - Si pide tiempo → tolerancia `±5%`.
  - Si pide cantidad → se respeta.
  - Si pide ambas → la cantidad es exacta y la duración se acerca lo más posible.
  - Si no especifica → rango por defecto `10–15` canciones.
- **Explícito:** filtro estricto sobre `explicit_lyrics` cuando se pide "nada explícito".
- **Salida imperfecta del LLM:** los defectos menores se corrigen o se descartan sin gastar otra llamada; solo falla lo que no se puede usar.
- **Expiración de previews Deezer:** las URLs de preview de Deezer traen token firmado `hdnea=exp=...` (~15 min). En v1.0.0 se reproducen en vivo; en Fase 2 (historial) se refrescarán on-demand por `deezerTrackId`/`isrc`.
- **ToS y atribución:** solo streaming de previews de 30 s (nunca descargar ni cachear audio en el servidor) + enlace a la plataforma + crédito visible a Deezer y *"provided courtesy of iTunes"* cuando aplique.

## Contrato JSON v1.0.0 (`POST /playlists/generate`)

Cada track devuelto incluye:
`isrc`, `deezerTrackId`, `title`, `artist`, `album`, `durationSec`, `explicit`, `popularityRank`, `coverUrl`, `previewUrl`, `previewSource` (`"deezer" | "itunes" | "none"`), `externalUrl`, `reason`.

## Límites por proceso y despliegue multi-réplica

Para proteger el tier gratuito de Gemini y la cuota de Deezer sin añadir infraestructura externa en v1.0.0, el proceso aplica tres mecanismos de control **en memoria por instancia**:

- **Concurrencia de generaciones (`MAX_CONCURRENT_GENERATIONS`, default `3`, rango `1..50`):** `GenerationLimiterService` acota el máximo de ejecuciones simultáneas de `POST /playlists/generate` con rechazo temprano (`503 CAPACITY_EXCEEDED`, sin cola de espera) y liberación idempotente ante éxito, error, timeout o desconexión del cliente.
- **Presupuesto temporal compartido de Gemini (`GEMINI_BUDGET_MAX_CALLS`, default `5`; `GEMINI_BUDGET_WINDOW_MS`, default `60000`):** `GeminiBudgetService` aplica una ventana deslizante compartida entre todos los clientes y ambas vueltas del grafo (`plan_and_propose` y `fill_gaps`). Si se agota antes de iniciar una generación (o en pase 1), responde `429 LLM_QUOTA_EXCEEDED` con cabecera `Retry-After` en segundos; si se agota justo antes de `fill_gaps` y ya existen pistas válidas de la vuelta 1, omite la segunda llamada (`retryOutcome: "skipped_budget"`) conservando el resultado del pase 1.
- **Cooldown compartido de Deezer (`DeezerClient`):** ante HTTP `429` o código de error de cuota de Deezer (`code: 4`), activa una pausa compartida entre todos los lotes del proceso respetando `Retry-After` (acotado a `1–60 s`, default `5 s`), frenando búsquedas nuevas y encoladas sin perder las pistas ya resueltas en el lote activo. Los errores aislados (`5xx`, `404`, timeouts o errores de red) no activan el cooldown.
- **Disponibilidad de healthcheck:** `GET /health` queda fuera de estos límites y responde `200 OK` incluso bajo saturación de concurrencia o agotamiento del presupuesto de Gemini.

**Alcance en despliegues multi-réplica:** estos límites, ventanas deslizantes y cooldowns viven en memoria dentro de cada proceso Node.js y no se sincronizan entre instancias. Si despliegas `N` réplicas detrás de un balanceador, la capacidad agregada efectiva será `N × límite` por réplica. Para respetar una cuota global de proveedor con varias réplicas, divide las variables por instancia (`cuota_total / N`) o migra la coordinación de límites a un store compartido (por ejemplo, Redis) en una fase posterior.
