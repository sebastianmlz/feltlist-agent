# Setup local de `feltlist-agent`

## Requisitos

- Node.js `>= 22` (probado con `v24.x`)
- `pnpm >= 10`
- Git y GitHub CLI (`gh`) autenticados
- Para el flujo multi-agente: Orca, Claude Code, Antigravity (`agy`) y Codex CLI

## Instalación

```bash
git clone https://github.com/sebastianmlz/feltlist-agent.git
cd feltlist-agent
pnpm install
cp .env.example .env
```

Completa `GEMINI_API_KEY` en `.env` (solo necesario para correr la API en vivo; todos los tests unitarios y E2E corren offline con mocks).

## Comandos diarios

```bash
pnpm dev             # NestJS en modo watch (http://localhost:3001)
pnpm lint            # ESLint
pnpm typecheck       # tsc --noEmit
pnpm test            # Vitest unitarios
pnpm test:e2e        # Supertest E2E (offline, deterministas)
pnpm build           # Compila dist/
pnpm openapi:export  # Exporta openapi/openapi.json
```

## Convención de secretos

Los agentes nunca leen `.env` ni `.env.*` (bloqueado por hooks en `.agents/hooks.json` y `.claude/settings.json`). Las pruebas nunca deben requerir llaves reales.
