# Requirements — 028-operational-maturity-and-attribution

## Objetivo

Incorporar madurez operativa en el ciclo de vida del servidor (#122) mediante apagado ordenado con drenaje acotado de generaciones en curso y separación explícita entre liveness (`GET /health`) y readiness (`GET /health/ready`), y corregir la atribución final de medios (#123) para reflejar únicamente los proveedores cuyos recursos sobreviven en la playlist ensamblada (incluyendo portadas aportadas por iTunes) manteniendo las métricas de actividad del lote por separado.

## Alcance

- **Incluye:**
  - **#122 (Apagado ordenado y readiness):**
    - Habilitar `app.enableShutdownHooks()` en `src/main.ts` y nueva variable de entorno validada con Zod `SHUTDOWN_DRAIN_TIMEOUT_MS` (default `15000`, rango `100..120000`) en `src/config/env.schema.ts`, `AppConfigService` y `.env.example`.
    - Nuevo coordinador de ciclo de vida `AppShutdownService` (`src/common/shutdown.service.ts`) que implementa `BeforeApplicationShutdown`, registra operaciones de generación en curso, drena hasta vaciar o vencer `SHUTDOWN_DRAIN_TIMEOUT_MS`, y dispara una señal `AbortSignal` al vencer el plazo para cancelar generaciones remanentes y liberar sus permisos en `GenerationLimiterService`.
    - Nuevo código de error `'SERVICE_UNAVAILABLE'` en `ERROR_CODES` (`src/common/errors.ts`, HTTP `503`) para rechazos por apagado en curso.
    - Separación entre liveness (`GET /health`, siempre `200 OK` sin sondear proveedores) y readiness (`GET /health/ready`, `200 OK` con `{ status: 'ready', version, uptimeSec }` cuando acepta tráfico y `503 SERVICE_UNAVAILABLE` con `ErrorEnvelope` en cuanto inicia el drenaje/apagado, sin sondear proveedores reales ni consumir throttling).
    - Integración en `GenerationLimiterService`, `PlaylistsService` y `PlaylistsController` (documentación Swagger del `503 SERVICE_UNAVAILABLE` por apagado) + regeneración de `openapi/openapi.json` con `pnpm openapi:export`.
  - **#123 (Atribución final separada de actividad de lote):**
    - Registro interno de origen de portada `coverSource?: CoverSource` (`'deezer' | 'itunes' | 'none'`) en `ResolvedCatalogTrack`, poblado por `CatalogService` en resolución Deezer y enriquecimiento iTunes (junto con `previewSource`).
    - Actualización de `resolveFinalAttribution` y `assembleResponse` (`src/agent/nodes/assemble-response.node.ts`) —actualizando la Decisión 2A de `specs/014-assemble-response/`— para incluir `'itunes'` y `ITUNES_ATTRIBUTION` únicamente cuando al menos una pista final tiene `previewSource === 'itunes'` o `coverSource === 'itunes'`, preservando `metrics.fallbackUsedCount` como contador de actividad del lote sin alterar el contrato público v1.0.0 de cada pista (`coverSource` se omite al serializar `finalPlaylist.tracks`).
  - Pruebas unitarias y E2E 100% offline con dobles locales para ambos issues.
- **No incluye (para después):**
  - Sondeos activos de salud contra Gemini, Deezer o iTunes en `/health` o `/health/ready`.
  - Coordinación de drenaje o estado de readiness compartido entre múltiples réplicas (ej. Redis).
  - Exponer `coverSource` como campo público en `PlaylistTrackDto` / contrato JSON v1.0.0.
  - Cambios al protocolo de señalización de contenedores externos (Kubernetes/Docker/Render).

## Criterios de aceptación

- **CA-1 (Drenaje acotado y configuración de apagado — #122):** Dado `SHUTDOWN_DRAIN_TIMEOUT_MS` validado en `parseEnv` (entero `100..120000`, default `15000`, expuesto en `AppConfigService.shutdownDrainTimeoutMs` y documentado en `.env.example`) y `app.enableShutdownHooks()` en `src/main.ts`, cuando comienza el apagado (`beforeApplicationShutdown`), entonces `AppShutdownService` cambia inmediatamente a estado de drenaje (`isShuttingDown === true`, `isReady === false`), espera a que las generaciones activas terminen dentro del plazo configurado y resuelve de inmediato en cuanto `inFlight === 0` sin dejar timers activos.
- **CA-2 (Separación liveness vs readiness sin sondeos externos — #122):** Dado el servidor activo y luego en estado de drenaje/apagado, cuando se consultan `GET /health` y `GET /health/ready` (ambos exentos de rate limiting y sin realizar llamadas de red a Gemini, Deezer o iTunes), entonces `GET /health` responde siempre `200 OK` (`{ status: 'ok', version, uptimeSec }`), mientras `GET /health/ready` responde `200 OK` (`{ status: 'ready', version, uptimeSec }`) en operación normal y `503 Service Unavailable` con sobre unificado `{ error: { code: 'SERVICE_UNAVAILABLE', message, requestId } }` durante el apagado; ambos endpoints y respuestas quedan reflejados en Swagger y `openapi/openapi.json`.
- **CA-3 (Simulación de cierre con petición activa — #122):** Dado una generación `POST /playlists/generate` en curso cuando se inicia el cierre (`app.close()` / `beforeApplicationShutdown`), entonces:
  1. Cualquier nueva petición `POST /playlists/generate` es rechazada de inmediato con HTTP `503` y código `SERVICE_UNAVAILABLE` sin iniciar el grafo ni consumir cuota.
  2. Si la generación activa termina antes de `SHUTDOWN_DRAIN_TIMEOUT_MS`, responde `200 OK` normalmente, libera su permiso en `GenerationLimiterService` (`inFlight === 0`) y el cierre concluye ordenado.
  3. Si la generación activa excede `SHUTDOWN_DRAIN_TIMEOUT_MS`, su `AbortSignal` es abortado, la generación se cancela (respondiendo `503 SERVICE_UNAVAILABLE` si el cliente sigue conectado), libera su permiso en `GenerationLimiterService` (`inFlight === 0`) y el cierre termina dentro del plazo acotado.
- **CA-4 (Registro interno de origen de portada y preview — #123):** Dado `CatalogService.resolveBatch`, cuando resuelve pistas desde Deezer y aplica fallback de iTunes, entonces cada `ResolvedCatalogTrack` registra `previewSource` y `coverSource` (`'deezer' | 'itunes' | 'none'`) con precisión: `'deezer'` si Deezer entregó la URL, `'itunes'` si faltaba en Deezer y iTunes la completó, y `'none'` si quedó `null`; las pistas enriquecidas solo en portada tienen `coverSource: 'itunes'` y `previewSource: 'deezer' | 'none'`, y las enriquecidas solo en preview tienen `previewSource: 'itunes'` y `coverSource: 'deezer' | 'none'`.
- **CA-5 (Atribución final basada en pistas sobrevivientes y métricas separadas — #123):** Dado un estado que pasa por `resolve_catalog`, `validate_and_fit` y `assemble_response`, entonces:
  1. `finalPlaylist.attribution` incluye siempre `deezer` (`DEEZER_ATTRIBUTION`) y agrega `'itunes'` + `ITUNES_ATTRIBUTION` (`notice: 'provided courtesy of iTunes'`) si y solo si al menos una pista en `validatedTracks` tiene `previewSource === 'itunes'` o `coverSource === 'itunes'` (cubriendo iTunes solo en portada y solo en preview).
  2. Si iTunes enriqueció una o más pistas del lote pero todas fueron descartadas antes del ensamblado final (p. ej. filtro explícito, artista excluido o recorte por cantidad/duración), `finalPlaylist.attribution` contiene únicamente `providers: ['deezer']` (sin clave `itunes`), mientras `finalPlaylist.metrics.fallbackUsedCount` conserva el conteo de actividad del lote (`>= 1`).
  3. `finalPlaylist.tracks` preserva los créditos visibles en `attribution` y omite el campo interno `coverSource` para no alterar el contrato público v1.0.0.

## Casos límite y errores

- **Llamadas repetidas a `beforeApplicationShutdown`:** el drenaje es idempotente; invocaciones concurrentes o repetidas reutilizan la misma promesa de drenaje sin duplicar timers ni fallar.
- **Apagado en reposo (`inFlight === 0`):** marca `isShuttingDown = true`, no espera `SHUTDOWN_DRAIN_TIMEOUT_MS` y resuelve inmediatamente.
- **Permisos liberados de forma idempotente:** si una generación cancelada por drenaje también dispara desconexión del cliente o timeout propio (`REQUEST_TIMEOUT_MS`), el callback `release()` en `GenerationLimiterService` y `AppShutdownService` nunca decrementa `inFlight` por debajo de `0`.
- **Cancelación por desconexión de cliente vs cancelación por apagado:** si el cliente desconecta (`options.signal.aborted`) antes de que venza el drenaje, mantiene el comportamiento actual (`AbortError` sin escribir en socket cerrado); si el drenaje vence primero mientras el cliente sigue conectado, responde `503 SERVICE_UNAVAILABLE`.
- **Rechazo defensivo en `GenerationLimiterService`:** incluso si `tryAcquire()` se invoca directamente mientras `isShuttingDown === true`, retorna `null` sin adquirir permiso.
- **Pista con `coverSource` ausente (tests unitarios legados o datos sintéticos):** `coverSource` es opcional en `ResolvedCatalogTrack`; `resolveFinalAttribution` trata `undefined` como no-iTunes sin fallar, preservando compatibilidad con fixtures existentes que solo fijan `previewSource`.
- **iTunes degradado (429/timeout/explícito filtrado en `allowExplicit: false`):** `coverSource` y `previewSource` permanecen en su valor previo (`'deezer'` o `'none'`), `fallbackUsedCount` no incrementa y no se agrega atribución de iTunes.
- **Validación de `SHUTDOWN_DRAIN_TIMEOUT_MS`:** valores `< 100`, `> 120000`, decimales o no numéricos fallan al arranque en `parseEnv`.
