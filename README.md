# FeltList Agent

Agentic workflow for playlist curation, built with **NestJS** and **LangGraph JS**. It turns natural-language mood prompts into verified, constraint-checked playlists backed by real tracks from **Deezer** and **iTunes** (ISRC-verified, 30s previews, zero hallucinated songs).

> Frontend companion: `feltlist-web` (Next.js 16 + shadcn/Base UI + RareUI).

## Architecture Overview

> **Status:** in development. The music catalog (Deezer search, matching, deduplication and iTunes fallback) is in place; the agent graph and `POST /playlists/generate` below are the v1.0.0 target. See the [roadmap](https://github.com/sebastianmlz/feltlist-agent/issues/23).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" width="100%" alt="Flow of POST /playlists/generate: plan_and_propose (Gemini) proposes songs, resolve_catalog matches them on Deezer with iTunes as fallback, and validate_and_fit checks the constraints. If songs or time are missing, fill_gaps (Gemini) runs once and goes back to resolve_catalog. Otherwise assemble_response returns the playlist JSON.">
</picture>

FeltList is an **agentic workflow**, not an autonomous agent. Gemini interprets the mood and proposes songs, deterministic code checks them against real catalogs, and the graph decides from the result whether to ask Gemini for more, once at most. That keeps cost bounded and every rule testable.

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

## License

[MIT](LICENSE)
