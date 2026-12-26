# Tasks — 017-rate-limiting-and-cors

- Issue: #16
- Rama: feat/017-rate-limiting-and-cors

## Tareas

- [ ] **T1 — Configurar rate limiting por IP con `@nestjs/throttler` y excluir `/health`**
  - `cubre:` CA-1, CA-3
  - `archivos:` `package.json`, `src/app.module.ts`, `src/health/health.controller.ts`, `test/app.e2e-spec.ts`, `test/security.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `test/security.e2e-spec.ts` con la suite E2E de rate limiting (permite hasta `RATE_LIMIT_MAX`, 3.ª petición devuelve `429` con envelope `RATE_LIMITED` + `x-request-id`, y `GET /health` responde `200` aunque la IP esté limitada; sin importar `@nestjs/throttler`) y actualiza `test/app.e2e-spec.ts` sobrescribiendo `APP_ENV_TOKEN` con `parseEnv({ ...process.env, RATE_LIMIT_MAX: '100' })` para que los ~17 requests de esa suite no disparen `429`.
    - **Implementador:** instala `@nestjs/throttler` con `pnpm add @nestjs/throttler`, registra `ThrottlerModule.forRootAsync` (leyendo `rateLimitTtlMs` y `rateLimitMax` desde `AppConfigService`) y `ThrottlerGuard` como `APP_GUARD` en `src/app.module.ts`, y decora `HealthController` con `@SkipThrottle()`.

- [ ] **T2 — Implementar CORS desde `CORS_ORIGINS` y bootstrap compartido (`configureApp`)**
  - `cubre:` CA-2, CA-3
  - `archivos:` `src/common/cors.ts`, `src/common/cors.spec.ts`, `src/common/index.ts`, `src/app.setup.ts`, `src/app.setup.spec.ts`, `src/main.ts`, `test/security.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `src/common/cors.spec.ts` (unitarios de `createCorsOptions`), `src/app.setup.spec.ts` (unitarios de `configureApp` para `enableCors` y `trust proxy` solo en producción) y amplía `test/security.e2e-spec.ts` con tests E2E de CORS (orígenes permitidos, múltiples orígenes, preflight `OPTIONS` `204`, orígenes rechazados incluyendo prefijo engañoso, requests sin `Origin`, headers expuestos `x-request-id` y `Retry-After`) y aislamiento por IP vía `X-Forwarded-For` en `NODE_ENV=production`.
    - **Implementador:** crea `src/common/cors.ts` (exportado desde `src/common/index.ts`), crea `src/app.setup.ts` (`configureApp`), y conecta `configureApp(app, config)` en `src/main.ts`.
