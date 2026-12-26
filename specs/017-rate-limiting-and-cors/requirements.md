# Requirements — 017-rate-limiting-and-cors

## Objetivo

Proteger la cuota del tier gratuito de Gemini mediante rate limiting configurable por IP con `@nestjs/throttler` y habilitar CORS basado en `CORS_ORIGINS` para que `feltlist-web` pueda consumir la API directamente desde el navegador de forma segura.

## Alcance

- **Incluye:**
  - Integración de `@nestjs/throttler` en `AppModule` alimentado por `AppConfigService` (`RATE_LIMIT_TTL_MS` y `RATE_LIMIT_MAX`).
  - Aplicación global de `ThrottlerGuard` vía `APP_GUARD`, excluyendo `GET /health` con `@SkipThrottle()` para no interrumpir healthchecks de infraestructura.
  - Respuesta HTTP `429` con el envelope unificado `RATE_LIMITED` (`{ error: { code: "RATE_LIMITED", message, requestId } }`) y header `x-request-id`.
  - Configuración de CORS estricta por lista blanca desde `CORS_ORIGINS` (orígenes separados por coma) mediante un helper puro (`createCorsOptions`) y una función compartida de bootstrap (`configureApp`) usada por `src/main.ts` y los tests E2E.
  - Activación de `trust proxy = 1` en Express únicamente cuando `NODE_ENV === "production"`, para que `req.ip` resuelva la IP real del cliente detrás de un reverse proxy.
  - Tests unitarios y E2E 100% offline que verifican throttling, exención de `/health`, aislamiento por IP y CORS (orígenes permitidos, no permitidos, preflight `OPTIONS` y requests sin `Origin`).
- **No incluye (para después):**
  - Timeouts end-to-end y degradación de upstreams (issue #71).
  - Suite E2E de flujos del grafo LangGraph (issue #17).
  - Almacenamiento distribuido de rate limiting (Redis); en v1.0.0 MVP basta el store en memoria de `@nestjs/throttler`.
  - Autenticación, cookies o `credentials: true` en CORS (v1.0.0 MVP es pública sin auth).
  - Wildcards (`*`) o patrones regex en `CORS_ORIGINS`.

## Criterios de aceptación

- **CA-1:** Dado un cliente identificado por IP y una configuración `RATE_LIMIT_MAX = N` dentro de una ventana `RATE_LIMIT_TTL_MS`, cuando realiza hasta `N` requests a endpoints protegidos (como `POST /playlists/generate` o `GET /`), entonces las primeras `N` peticiones no son bloqueadas por rate limiting; cuando realiza la petición `N + 1` dentro de la misma ventana, entonces recibe HTTP `429` con header `x-request-id` y body `{ error: { code: "RATE_LIMITED", message: <string>, requestId: <string> } }`. Además, `GET /health` no queda bloqueado por rate limiting (`@SkipThrottle()`).
- **CA-2:** Dada una lista de orígenes configurada en `CORS_ORIGINS` (uno o varios separados por coma), cuando llega una petición HTTP o preflight `OPTIONS` con un header `Origin` incluido en la lista, entonces la respuesta incluye `Access-Control-Allow-Origin` igual al origen exacto, expone `x-request-id` y `Retry-After`, y en preflight responde `204` con los métodos y headers permitidos; cuando llega una petición con un `Origin` no permitido (incluyendo prefijos engañosos como `https://feltlist.app.evil.com`), entonces la respuesta omite `Access-Control-Allow-Origin`; cuando la petición no trae header `Origin` (p. ej. `curl` o healthchecks), entonces se procesa normalmente sin error CORS.
- **CA-3:** Existen tests unitarios y E2E offline (`pnpm test` y `pnpm test:e2e`) que verifican el comportamiento de throttling (límite, envelope `429 RATE_LIMITED`, exención de `/health`, aislamiento por IP con `trust proxy` en producción) y CORS (orígenes permitidos, múltiples orígenes, origen rechazado, preflight `OPTIONS` y peticiones sin `Origin`), sin llamadas reales a red ni regresión en `test/app.e2e-spec.ts`.

## Casos límite y errores

- **Múltiples orígenes en `CORS_ORIGINS`:** lista separada por comas con espacios (`https://feltlist.app, https://preview.feltlist.app`); solo se refleja el origen exacto que hizo la petición, nunca `*` ni la lista completa.
- **Prefijo engañoso de origen:** si `CORS_ORIGINS` contiene `https://feltlist.app`, un request con `Origin: https://feltlist.app.evil.com` o `http://feltlist.app` debe ser rechazado (sin `Access-Control-Allow-Origin`).
- **Petición sin header `Origin`:** clientes no-navegador (`curl`, monitoreo, pruebas) no deben fallar por CORS.
- **Preflight `OPTIONS`:** debe responder `204` para orígenes permitidos con `Access-Control-Allow-Methods` (`GET, POST, OPTIONS`) y `Access-Control-Allow-Headers` (`Content-Type, Accept, x-request-id`).
- **Healthcheck bajo carga:** `GET /health` debe seguir respondiendo `200` aunque la misma IP haya agotado su cuota en otros endpoints.
- **Detrás de reverse proxy en producción:** con `NODE_ENV=production`, `trust proxy = 1` garantiza que dos clientes con distinta IP en `X-Forwarded-For` no compartan la misma cuota; fuera de producción `trust proxy` permanece desactivado.
- **Interacción con `test/app.e2e-spec.ts`:** la suite existente envía >10 requests contra una misma instancia de `AppModule`; debe sobrescribir `RATE_LIMIT_MAX` a un valor holgado (p. ej. `100`) en su setup de test para no disparar `429` accidentalmente.
