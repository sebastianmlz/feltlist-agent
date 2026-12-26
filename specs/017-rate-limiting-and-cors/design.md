# Design — 017-rate-limiting-and-cors

## Decisiones de diseño

1. **Rate limiting global con exención explícita de `/health`:**
   - Se registra `ThrottlerModule.forRootAsync` en `AppModule` inyectando `AppConfigService` (`ttl: config.rateLimitTtlMs`, `limit: config.rateLimitMax`), cumpliendo la regla de no leer `process.env` fuera de `src/config/`.
   - `ThrottlerGuard` se registra globalmente vía `APP_GUARD` para proteger toda la API pública (especialmente `POST /playlists/generate`).
   - `HealthController` lleva `@SkipThrottle()` para que sondas de liveness/readiness del hosting nunca reciban `429`.
   - `HttpExceptionFilter` (`src/common/http-exception.filter.ts`) ya mapea `HttpStatus.TOO_MANY_REQUESTS` (`429`) a `code: 'RATE_LIMITED'`. Como `ThrottlerException` hereda de `HttpException` con status `429`, el envelope unificado `{ error: { code: 'RATE_LIMITED', message, requestId } }` funciona sin modificar el filtro ni `openapi/openapi.json`.
2. **CORS estándar por lista blanca (omitir `Access-Control-Allow-Origin` en orígenes no permitidos):**
   - En lugar de lanzar HTTP `403` custom, se usa el comportamiento estándar de CORS (`callback(null, false)`): el servidor omite `Access-Control-Allow-Origin` y el navegador bloquea la lectura de la respuesta; las peticiones sin `Origin` (`curl`, healthchecks) pasan con `callback(null, true)`.
   - `credentials: false` porque v1.0.0 MVP no usa cookies ni autenticación.
   - Se exponen `x-request-id` y `Retry-After` en `exposedHeaders` para que `feltlist-web` pueda mostrar el ID de trazabilidad en errores y respetar el tiempo de espera ante `429`.
3. **Bootstrap compartido (`configureApp`) + `trust proxy` en producción:**
   - `src/main.ts` y los tests E2E deben compartir exactamente la misma configuración de CORS y `trust proxy`. Por eso se extrae `configureApp(app, config)` en `src/app.setup.ts`.
   - Cuando `config.isProduction` es `true`, `configureApp` establece `trust proxy = 1` en la instancia de Express (`app.getHttpAdapter().getInstance()`), permitiendo que `ThrottlerGuard` (que lee `req.ips[0] ?? req.ip`) aísle cuotas por IP real detrás de un reverse proxy (Render, Railway, Fly, Cloudflare). En `development` y `test` no se activa.
4. **Aislamiento de la suite E2E existente (`test/app.e2e-spec.ts`):**
   - `test/app.e2e-spec.ts` realiza ~17 requests contra el mismo `app` con configuración por defecto (`RATE_LIMIT_MAX=10`). Al activar `ThrottlerGuard` globalmente, fallaría con `429` a partir del request #11.
   - En T1, el **Tester** debe sobrescribir `APP_ENV_TOKEN` en `test/app.e2e-spec.ts` con `parseEnv({ ...process.env, RATE_LIMIT_MAX: '100' })` (el Implementador tiene bloqueada la edición de `*.e2e-spec.ts`).

## Contratos e interfaces

- **Módulos / archivos:**
  - `package.json`: agregar dependencia `@nestjs/throttler` vía `pnpm add @nestjs/throttler` (nunca editar `pnpm-lock.yaml` a mano).
  - `src/app.module.ts`: importar `ThrottlerModule.forRootAsync(...)` y registrar `{ provide: APP_GUARD, useClass: ThrottlerGuard }` en `providers`.
  - `src/health/health.controller.ts`: agregar decorador `@SkipThrottle()` a nivel de clase `HealthController`.
  - `src/common/cors.ts` (re-exportado en `src/common/index.ts`): constantes y fábrica `createCorsOptions`.
  - `src/app.setup.ts`: función `configureApp`.
  - `src/main.ts`: llamar `configureApp(app, config)` antes de `setupSwagger(app)` y `app.listen(config.port)`.

- **Firmas exportadas:**

```ts
// src/common/cors.ts
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { REQUEST_ID_HEADER } from './request-id.middleware';

export const CORS_ALLOWED_METHODS = ['GET', 'POST', 'OPTIONS'] as const;
export const CORS_ALLOWED_HEADERS = ['Content-Type', 'Accept', REQUEST_ID_HEADER] as const;
export const CORS_EXPOSED_HEADERS = [REQUEST_ID_HEADER, 'Retry-After'] as const;

export function createCorsOptions(allowedOrigins: readonly string[]): CorsOptions;
```

Comportamiento contractual de `createCorsOptions(allowedOrigins)`:
- Normaliza entradas con `.trim()` descartando vacías y construye un `Set<string>`.
- `origin(requestOrigin, callback)`:
  - Si `!requestOrigin` → `callback(null, true)`.
  - Si `allowedSet.has(requestOrigin)` → `callback(null, true)`.
  - En otro caso → `callback(null, false)`.
- `methods`: `[...CORS_ALLOWED_METHODS]`.
- `allowedHeaders`: `[...CORS_ALLOWED_HEADERS]`.
- `exposedHeaders`: `[...CORS_EXPOSED_HEADERS]`.
- `credentials`: `false`.
- `optionsSuccessStatus`: `204`.

```ts
// src/app.setup.ts
import type { INestApplication } from '@nestjs/common';
import type { AppConfigService } from './config';

export function configureApp(app: INestApplication, config: AppConfigService): void;
```

Comportamiento contractual de `configureApp(app, config)`:
- Si `config.isProduction` es `true`, obtiene la instancia HTTP subyacente (`app.getHttpAdapter().getInstance()`) y, si expone `.set`, llama `instance.set('trust proxy', 1)`.
- Llama `app.enableCors(createCorsOptions(config.corsOrigins))`.

- **Configuración de `ThrottlerModule` en `src/app.module.ts`:**

```ts
ThrottlerModule.forRootAsync({
  inject: [AppConfigService],
  useFactory: (config: AppConfigService) => ({
    throttlers: [
      {
        name: 'default',
        ttl: config.rateLimitTtlMs,
        limit: config.rateLimitMax,
      },
    ],
  }),
})
```

- **Códigos de error:**
  - `RATE_LIMITED` (`429 Too Many Requests`): devuelto por `HttpExceptionFilter` al capturar `ThrottlerException`, con envelope `{ error: { code: 'RATE_LIMITED', message, requestId } }` y header `x-request-id`.
  - No se agregan nuevos `ErrorCode` ni se modifica `openapi/openapi.json`.

## Pruebas

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/common/cors.spec.ts` (cubre **CA-2, CA-3**):
    - Permite orígenes configurados exactos (`callback(null, true)`).
    - Permite requests sin header `Origin` (`undefined`).
    - Rechaza orígenes no configurados (`callback(null, false)`), incluyendo prefijos engañosos (`https://feltlist.app.evil.com`) y esquemas distintos (`http://feltlist.app`).
    - Verifica `methods`, `allowedHeaders`, `exposedHeaders`, `credentials: false` y `optionsSuccessStatus: 204`.
  - `src/app.setup.spec.ts` (cubre **CA-2, CA-3**):
    - Verifica que `configureApp` invoca `app.enableCors(...)` usando `config.corsOrigins`.
    - Verifica que `trust proxy` se configura a `1` solo cuando `config.isProduction === true` y no se configura cuando `isProduction === false`.
- **E2E (`test/*.e2e-spec.ts`):**
  - `test/security.e2e-spec.ts` (cubre **CA-1, CA-2, CA-3**):
    - **Throttling (T1):** con `APP_ENV_TOKEN` sobrescrito (`RATE_LIMIT_MAX: '2'`, `RATE_LIMIT_TTL_MS: '60000'`), las primeras 2 peticiones a `POST /playlists/generate` (o `GET /`) devuelven `200`; la 3.ª devuelve `429` con `{ error: { code: 'RATE_LIMITED', message: expect.any(String), requestId } }` y header `x-request-id`.
    - **Exención `/health` (T1):** incluso después de exceder el límite por IP, `GET /health` sigue devolviendo `200`.
    - **CORS (T2):** usando `configureApp(app, config)` con `CORS_ORIGINS: 'https://feltlist.app,https://preview.feltlist.app'`:
      - Request con `Origin: https://feltlist.app` y con `Origin: https://preview.feltlist.app` devuelven `Access-Control-Allow-Origin` exacto y `Access-Control-Expose-Headers` con `x-request-id` y `Retry-After`.
      - Preflight `OPTIONS /playlists/generate` con origen permitido devuelve `204` y headers `Access-Control-Allow-Methods` / `Access-Control-Allow-Headers`.
      - Request con `Origin: https://evil.example` y con `Origin: https://feltlist.app.evil.com` omiten `Access-Control-Allow-Origin`.
      - Request sin header `Origin` responde `200` normalmente.
    - **Aislamiento por IP en producción (T2):** con `NODE_ENV: 'production'`, `GEMINI_API_KEY: 'test-key'`, `RATE_LIMIT_MAX: '2'` y `configureApp(app, config)`, dos clientes con distinto `X-Forwarded-For` (`203.0.113.10` y `203.0.113.20`) tienen cuotas independientes; el 3.º request de `203.0.113.10` devuelve `429 RATE_LIMITED` mientras `203.0.113.20` sigue recibiendo `200`.
  - `test/app.e2e-spec.ts` (ajuste en T1):
    - Sobrescribir `APP_ENV_TOKEN` con `parseEnv({ ...process.env, RATE_LIMIT_MAX: '100' })` para evitar falsos positivos de throttling en la suite funcional existente.
- **Mocks / Fakes:**
  - `PlaylistGraphRunner` mockeado con `{ run: vi.fn() }` en `test/security.e2e-spec.ts` (sin llamadas a Gemini, Deezer ni iTunes).
  - En tests unitarios de `app.setup.spec.ts`, fakes ligeros de `INestApplication` y `AppConfigService`.
  - Los tests NO importan `@nestjs/throttler` directamente (verifican el comportamiento HTTP y de configuración), de modo que compilan y corren en rojo antes de que el Implementador instale el paquete.
