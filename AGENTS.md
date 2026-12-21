# feltlist-agent

Backend agéntico de **FeltList** construido con **NestJS** y **LangGraph JS**: convierte prompts de estado de ánimo en playlists verificadas con canciones reales de Deezer e iTunes (respaldadas por ISRC y previews de 30 s). Repo público y de portafolio.

## Comandos

| Comando | Qué hace |
| --- | --- |
| `pnpm dev` | Arranca NestJS en modo watch (`http://localhost:3001`) |
| `pnpm lint` | ESLint |
| `pnpm typecheck` | `tsc --noEmit` con TypeScript estricto |
| `pnpm test` | Vitest unitarios: `src/**/*.spec.ts`. Salida corta: `pnpm test --reporter=dot` |
| `pnpm test:e2e` | Vitest + Supertest (`test/**/*.e2e-spec.ts`), 100% offline con mocks |
| `pnpm build` | Compila `dist/` |
| `pnpm openapi:export` | Genera `openapi/openapi.json` desde Swagger para `feltlist-web` |

Una tarea está hecha cuando pasan `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.

## Stack y convenciones

- NestJS + TypeScript estricto (`strict: true`, `noUncheckedIndexedAccess: true`), Node.js 22+ y `pnpm`. Alias `@/*` → `src/*`.
- Identificadores, ramas, commits, DTOs y mensajes de API en inglés; documentación interna, specs y comentarios para personas en español.
- Configuración: validada con **Zod** al arranque (`src/config/`). Nunca leer `process.env` directo fuera de `src/config/`.
- Grafo agéntico (`src/agent/`): `@langchain/langgraph` + `@langchain/google-genai` con **Zod** (`withStructuredOutput`). Presupuesto estricto de Gemini free tier: 1 llamada en el caso normal, máximo 2 con `retryCount < 1` (`fill_gaps`).
- Catálogo (`src/catalog/`):
  - **Deezer Public API:** `GET /search?q=<artist> <title>&limit=3` (query plana, sin comillas) devuelve `isrc` directo. Matching y deduplicación local en TypeScript.
  - **iTunes Search API:** estrictamente fallback cuando falta `previewUrl` o `coverUrl` en Deezer (~20 req/min, degradación silenciosa ante 429/timeout).
  - Si ni Deezer ni iTunes tienen preview, la canción se conserva con `previewUrl: null` y `previewSource: "none"`.
  - Nunca descargar ni cachear archivos de audio en el servidor. Incluir atribución visible (Deezer / iTunes).
- Reglas de negocio (`validate_and_fit` puro y determinista):
  - Duración solicitada → tolerancia `±5%`.
  - Cantidad solicitada → se respeta.
  - Sin especificar → rango por defecto `10–15` canciones.
  - "Nada explícito" → filtro estricto sobre `explicit_lyrics`.
- Contrato HTTP (`src/playlists/`): DTOs con `class-validator` y `@nestjs/swagger`; errores unificados vía `HttpExceptionFilter` (`{ error: { code, message, requestId, details? } }`).
- Tests: unitarios junto al código (`src/**/*.spec.ts`) y E2E en `test/**/*.e2e-spec.ts`. **Nunca** hacer llamadas reales a Gemini, Deezer o iTunes en tests.

## Reglas para todos los agentes

- No leas `.env` ni `.env.*` ni pidas secretos. Usa `.env.example` para ver qué variables existen.
- No hagas `git push` ni reescribas la historia. La rama de la feature y los commits (uno por tarea) los hace el orquestador; ningún otro agente cambia de rama. Ramas, commits y PRs: `docs/git.md`.
- No edites a mano `pnpm-lock.yaml` (usa `pnpm add`) ni `openapi/openapi.json` (usa `pnpm openapi:export`).
- Toca solo los archivos de tu tarea. Si necesitas otro, dilo en `motivo`.
- Este archivo y `CLAUDE.md` no cambian a mitad de una feature: invalidarían el caché de todos los agentes. El estado va en `tasks.md`, nunca acá.

## Flujo SDD

El proceso completo está en `docs/sdd.md`. Cada feature vive en `specs/NNN-<feature>/` (`requirements.md`, `design.md`, `tasks.md`, `metricas.md`), con plantillas en `specs/_plantillas/`. La spec manda: si algo no cierra con ella, no lo inventes; dilo.

Cuando un agente termina su parte, responde solo con esto:

```
estado: aprobado | rechazado | hecho
motivo: máximo 3 líneas
archivos: lista de rutas tocadas
```

El evaluador suma una línea, `observaciones:`, con lo menor que no bloquea (máximo 3 líneas, o `ninguna`).

Commits: uno por tarea, en inglés, con la forma `feat(<feature>): T3 <description> [CA-2]` (o `fix`, `test`, `chore`, `docs`). Sin `Co-Authored-By` de ningún agente.
