# FeltList Agent

> Turn natural-language mood prompts into verified, constraint-checked playlists backed by real tracks from **Deezer** and **iTunes** — ISRC-verified, 30-second audio previews, and zero hallucinated songs.

Built with **NestJS 11**, **TypeScript (strict)**, and **LangGraph JS**, FeltList Agent is the backend service powering the **FeltList** ecosystem (frontend companion: `feltlist-web`, built with Next.js 16 + shadcn/Base UI + RareUI).

## Why FeltList Agent?

Asking an LLM directly for a playlist produces plausible-looking lists full of subtle failures: invented song titles, mismatched artists, wrong total durations, explicit tracks when you asked for clean music, or dead links with no audio preview.

FeltList solves this with a **bounded agentic workflow** rather than an open-ended autonomous agent:

- **Zero hallucinated tracks:** Every candidate proposed by Gemini is matched against the **Deezer Public API**, normalized locally in TypeScript, and deduplicated by **ISRC**.
- **Deterministic constraint enforcement:** Duration (`±5%` tolerance), exact track count, default range (`10–15` tracks), explicit-content filtering, and popularity balancing run in pure, unit-tested TypeScript — never left to LLM guesswork.
- **Strict free-tier LLM budget:** Designed around Gemini's free tier (~20 RPD / 5 RPM), the graph makes **1 LLM call** in the common case and **at most 2** (`retryCount < 1`) when gaps remain after catalog resolution.
- **Resilient preview & artwork fallback:** When Deezer lacks a 30s preview or cover artwork, **iTunes Search API** acts as a rate-limited fallback with silent degradation; tracks without any preview are preserved transparently (`previewUrl: null`, `previewSource: "none"`).
- **Production hardening:** Per-IP rate limiting, strict CORS allowlist, end-to-end request deadlines (`REQUEST_TIMEOUT_MS`) with `AbortSignal` propagation, graceful partial degradation, and a unified HTTP error envelope.

## Architecture Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" width="100%" alt="Flow of POST /playlists/generate: plan_and_propose (Gemini) proposes songs, resolve_catalog matches them on Deezer with iTunes as fallback, and validate_and_fit checks the constraints. If songs or time are missing, fill_gaps (Gemini) runs once and goes back to resolve_catalog. Otherwise assemble_response returns the playlist JSON.">
</picture>

### 5-Node LangGraph JS Workflow

| Node | Kind | Responsibility |
| --- | --- | --- |
| `plan_and_propose` | LLM #1 (Gemini + Zod) | Infers constraints (`targetDurationSec`, `targetTrackCount`, `allowExplicit`, `popularityBalance`, `moodTags`) and proposes a playlist title, `moodSummary`, and candidates with a **+40% buffer** to absorb catalog misses or filters. |
| `resolve_catalog` | Deterministic HTTP | Queries Deezer (`GET /search?q=<artist> <title>&limit=3`), applies local fuzzy matching, clean-version preference, and ISRC deduplication, and falls back to iTunes Search API when `previewUrl` or `coverUrl` is missing. |
| `validate_and_fit` | Deterministic Pure | Enforces `allowExplicit === false`, fits tracks to duration (`±5%`), exact count, or default `10–15` range, balances popularity using Deezer `rank`, and computes any remaining track or duration gaps. |
| `fill_gaps` | LLM #2 (Conditional, max 1x) | Runs **only** if gaps remain **and** `retryCount < 1`. Requests complementary candidates avoiding already selected or failed tracks, then loops back to `resolve_catalog` → `validate_and_fit`. |
| `assemble_response` | Deterministic Pure | Builds the final API contract: metadata, up to 4 unique `coverCollageUrls`, applied constraints, provider attribution, execution metrics, and ordered `tracks[]`. |

## API Example

Interactive Swagger documentation is available in non-production environments at `http://localhost:3001/docs`, and the frozen OpenAPI 3.0 schema lives at [`openapi/openapi.json`](openapi/openapi.json).

### Request (`POST /playlists/generate`)

```bash
curl -X POST http://localhost:3001/playlists/generate \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "30 minutes of upbeat indie rock for a morning run, no explicit lyrics"
  }'
```

### Response (`200 OK`)

*(Abbreviated to 1 of 8 tracks for readability.)*

```json
{
  "title": "Morning Run Indie Boost",
  "moodSummary": "Upbeat, driving indie rock tracks paced for a clean 30-minute morning run.",
  "coverCollageUrls": [
    "https://cdn-images.dzcdn.net/images/cover/a1b2c3d4e5f6/500x500-000000-80-0-0.jpg",
    "https://cdn-images.dzcdn.net/images/cover/f6e5d4c3b2a1/500x500-000000-80-0-0.jpg"
  ],
  "totalDurationSec": 1794,
  "trackCount": 8,
  "constraintsApplied": {
    "targetDurationSec": 1800,
    "allowExplicit": false,
    "popularityBalance": "balanced",
    "moodTags": ["upbeat", "indie rock", "morning run"]
  },
  "attribution": {
    "providers": ["deezer", "itunes"],
    "deezer": {
      "name": "Deezer",
      "url": "https://www.deezer.com"
    },
    "itunes": {
      "name": "iTunes",
      "notice": "provided courtesy of iTunes",
      "url": "https://www.apple.com/itunes/"
    }
  },
  "metrics": {
    "llmCalls": 1,
    "retryCount": 0,
    "resolvedCount": 14,
    "fallbackUsedCount": 1,
    "latencyMs": 2340
  },
  "tracks": [
    {
      "isrc": "USUG11000432",
      "deezerTrackId": "3135556",
      "title": "Lisztomania",
      "artist": "Phoenix",
      "album": "Wolfgang Amadeus Phoenix",
      "durationSec": 241,
      "explicit": false,
      "popularityRank": 742150,
      "coverUrl": "https://cdn-images.dzcdn.net/images/cover/a1b2c3d4e5f6/500x500-000000-80-0-0.jpg",
      "previewUrl": "https://cdnt-preview.dzcdn.net/api/1/1/example.mp3",
      "previewSource": "deezer",
      "externalUrl": "https://www.deezer.com/track/3135556",
      "reason": "High-energy synth-guitar groove that sets an upbeat running cadence."
    }
  ]
}
```

### Unified Error Envelope

All error responses (`400`, `422`, `429`, `503`, `504`) share a consistent structure produced by `HttpExceptionFilter`:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "requestId": "8b2c4e2a-5f2b-4d7c-9c2a-1e8b3c4d5e6f",
    "details": {
      "fields": ["prompt must be longer than or equal to 3 characters"]
    }
  }
}
```

Other endpoints: `GET /health` returns `{ "status": "ok", "version": "...", "uptimeSec": 42 }`.

## Tech Stack

| Layer | Technology |
| --- | --- |
| Runtime & Language | Node.js `>= 22`, TypeScript 5.8 (`strict: true`, `noUncheckedIndexedAccess: true`), `pnpm` |
| Backend Framework | NestJS 11 (`@nestjs/platform-express`, `@nestjs/throttler`, `@nestjs/swagger`) |
| Agentic Orchestration | LangGraph JS (`@langchain/langgraph`) + Gemini (`@langchain/google-genai`) with Zod structured outputs |
| Validation & Contracts | Zod 4 (env config & LLM schemas), `class-validator` + OpenAPI 3.0 export |
| Music Catalog | Deezer Public API (primary + ISRC) & iTunes Search API (rate-limited preview/cover fallback) |
| Testing & Quality | Vitest (unit + offline evals), Supertest (100% offline E2E), ESLint 10, Prettier, GitHub Actions CI |

## Spec-Driven Development (SDD) Highlights

This repository was engineered end-to-end using **Spec-Driven Development** across 19 atomic feature specs (`specs/001-deezer-client` through `specs/019-e2e-playlist-flows`):

- **Spec before code:** Every capability starts with `requirements.md`, `design.md`, `tasks.md`, and `metricas.md` reviewed at explicit human decision gates before implementation begins.
- **TDD + role separation:** A multi-provider workflow separates Planning, Red-Test authoring, Implementation, Verification, and an independent read-only Audit before PR creation, enforced mechanically via `.agents/hooks/reglas.mjs`.
- **Zero-network test suite:** **854 unit tests** and **44 E2E tests** run 100% offline with a zero-network guard over `globalThis.fetch`, ensuring deterministic CI with no external API flakiness or secret requirements.
- **Offline playlist evals:** Deterministic prompt evaluation suite (`pnpm eval:playlists` and `pnpm eval:compare`) with optional LangSmith tracing (disabled by default and blocked in production).

## Local Setup

### Prerequisites

- **Node.js** `>= 22`
- **pnpm** `>= 10`
- A **Gemini API key** (only required to call `POST /playlists/generate` live; all tests run 100% offline)

### Installation

```bash
git clone https://github.com/sebastianmlz/feltlist-agent.git
cd feltlist-agent
pnpm install
cp .env.example .env
```

Set `GEMINI_API_KEY` in the copied environment file (see [`.env.example`](.env.example)), then start the server:

```bash
pnpm dev
```

The API starts at `http://localhost:3001` (Swagger UI at `http://localhost:3001/docs`).

### Key Environment Variables

All environment variables are validated at startup with Zod (`src/config/`). See [`.env.example`](.env.example) for defaults:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | HTTP server port |
| `GEMINI_API_KEY` | *(required)* | Google Gemini API key |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model ID used by `plan_and_propose` and `fill_gaps` |
| `CORS_ORIGINS` | `http://localhost:3000` | Comma-separated CORS allowlist |
| `HTTP_TIMEOUT_MS` | `8000` | Per-request timeout for catalog HTTP calls (ms) |
| `REQUEST_TIMEOUT_MS` | `25000` | End-to-end deadline for `POST /playlists/generate` (`1000–120000` ms) |
| `CATALOG_CONCURRENCY` | `5` | Max concurrent Deezer/iTunes resolution requests |
| `RATE_LIMIT_TTL_MS` / `RATE_LIMIT_MAX` | `60000` / `10` | Per-IP sliding-window rate limit |
| `TRUST_PROXY_HOPS` | `0` (dev/test), `1` (prod) | Express `trust proxy` hop count (`0–10`) for accurate client IP detection |

## Testing & Verification

All test suites run **100% offline** with deterministic mocks — no real calls to Gemini, Deezer, or iTunes are ever made.

```bash
pnpm lint            # ESLint
pnpm format:check    # Prettier check
pnpm typecheck       # Strict tsc --noEmit
pnpm test            # Vitest unit tests
pnpm test:e2e        # Supertest E2E suite (offline, mocked boundaries)
pnpm test:hooks      # Agent security hook tests
pnpm build           # Production TypeScript build
pnpm openapi:export  # Regenerate openapi/openapi.json from Swagger
pnpm eval:playlists  # Deterministic playlist workflow evals
```

## Documentation

- [Architecture & Business Rules](docs/architecture.md)
- [Spec-Driven Development (SDD) & Multi-Agent Flow](docs/sdd.md)
- [Git Workflow, Issues, Commits & PRs](docs/git.md)
- [Local Setup](docs/setup.md)

## Attribution

- Track metadata, cover artwork, ISRC identifiers, and 30-second audio previews are powered by the [Deezer Public API](https://developers.deezer.com/api).
- Fallback 30-second previews and cover artwork are **provided courtesy of [iTunes](https://www.apple.com/itunes/)**.
- **Audio & ToS compliance:** FeltList streams 30-second preview URLs directly to clients and never downloads, proxies, or caches audio files on the server. Each returned track includes a direct `externalUrl` link back to its source platform.

## License

[MIT](LICENSE)
