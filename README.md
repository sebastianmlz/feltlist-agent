# FeltList Agent

Agentic playlist curation backend built with **NestJS** and **LangGraph JS**. Turns natural-language mood prompts into verified, constraint-checked playlists backed by real tracks from **Deezer** and **iTunes** (ISRC-verified, 30s previews, zero hallucinated songs).

> Frontend companion: `feltlist-web` (Next.js 16 + shadcn/Base UI + RareUI).

## Architecture Overview

```mermaid
flowchart LR
  A[POST /playlists/generate] --> B[plan_and_propose<br/>Gemini +40% buffer]
  B --> C[resolve_catalog<br/>Deezer ISRC + iTunes fallback]
  C --> D[validate_and_fit<br/>Duration ±5% / Count / Explicit / Rank]
  D -->|Gaps & retryCount < 1| E[fill_gaps<br/>Gemini max 1 retry]
  E --> C
  D -->|Satisfied or retryCount >= 1| F[assemble_response<br/>Collage + Metrics + Attribution]
  F --> G[Structured JSON Response]
```

## Documentation

- [Architecture & Business Rules](docs/architecture.md)
- [Spec-Driven Development (SDD) & Multi-Agent Flow](docs/sdd.md)
- [Git Workflow, Issues, Commits & PRs](docs/git.md)
- [Local Setup](docs/setup.md)

## Quick Start

```bash
pnpm install
cp .env.example .env
pnpm dev
```

## Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Start NestJS in watch mode |
| `pnpm build` | Compile TypeScript production build |
| `pnpm lint` | Run ESLint |
| `pnpm typecheck` | Run strict `tsc --noEmit` |
| `pnpm test` | Run Vitest unit tests |
| `pnpm test:e2e` | Run Supertest E2E tests (offline, mocked) |
| `pnpm openapi:export` | Export `openapi/openapi.json` for `feltlist-web` |

## Attribution

- Track metadata, cover artwork, and 30-second audio previews are powered by the [Deezer Public API](https://developers.deezer.com/api).
- Fallback previews and artwork are provided courtesy of iTunes.
