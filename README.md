# feltlist-agent

An HTTP API that turns a mood or activity prompt into a playlist of real tracks from Deezer and iTunes, checked against the constraints in the prompt. It is built with NestJS, TypeScript and LangGraph JS as the backend for `feltlist-web`.

Asking a language model directly for a playlist usually returns a mix of invented tracks, wrong durations, explicit songs when clean ones were requested, or dead links. Here the model only interprets the prompt and proposes candidates. Everything else (catalog lookup, matching, deduplication, explicit filtering and duration fitting) runs in deterministic TypeScript code.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" width="100%" alt="Flow of POST /playlists/generate: plan_and_propose (Gemini) proposes songs, resolve_catalog matches them on Deezer with iTunes as fallback, and validate_and_fit checks the constraints. If songs or time are missing, fill_gaps (Gemini) runs once and goes back to resolve_catalog. Otherwise assemble_response returns the playlist JSON.">
</picture>

The graph is bounded rather than open-ended. The Gemini free tier allows roughly 20 requests a day and 5 per minute, so the workflow makes one model call in the normal case and at most two when songs or time are still missing.

1. **`plan_and_propose` (Gemini + Zod).** Reads the prompt, extracts constraints (`targetDurationSec`, `targetTrackCount`, `allowExplicit`, `popularityBalance`, `moodTags`), and proposes a title, short summary and candidate tracks with a 40% buffer to absorb tracks that fail lookup or get filtered out.
2. **`resolve_catalog` (Deezer + iTunes).** Searches each candidate on the Deezer Public API (`GET /search?q=<artist> <title>&limit=3`), normalizes titles and artists locally, prefers clean versions when requested, and deduplicates by ISRC. When Deezer does not return a 30-second preview or cover image, it falls back to the iTunes Search API. iTunes is rate-limited to about 20 requests per minute, so timeouts or 429 responses degrade silently instead of failing the request. Tracks with no preview in either catalog are kept with `previewUrl: null` and `previewSource: "none"`.
3. **`validate_and_fit` (pure TypeScript).** Drops explicit tracks when `allowExplicit` is `false`, fits the list to the requested duration (`±5%` tolerance), exact track count, or default `10–15` tracks, balances popularity using Deezer's `rank`, and computes any remaining gap in tracks or seconds.
4. **`fill_gaps` (Gemini, at most once).** Runs only if `validate_and_fit` reports a gap and `retryCount < 1`. It asks for complementary tracks while avoiding songs already selected or rejected, then loops back through `resolve_catalog` and `validate_and_fit`.
5. **`assemble_response` (pure TypeScript).** Builds the final payload with up to 4 unique cover URLs for the collage, applied constraints, provider attribution, execution metrics and the ordered track list.

## API

In non-production environments, Swagger UI is served at `http://localhost:3001/docs`. The exported OpenAPI 3.0 schema is committed at [`openapi/openapi.json`](openapi/openapi.json) for `feltlist-web`.

### `POST /playlists/generate`

```bash
curl -X POST http://localhost:3001/playlists/generate \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "30 minutes of upbeat indie rock for a morning run, no explicit lyrics"
  }'
```

Response (`200 OK`, shortened to 1 of 8 tracks):

```json
{
  "title": "Morning Run Indie Boost",
  "moodSummary": "Upbeat indie rock tracks paced for a clean 30-minute morning run.",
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
      "reason": "Upbeat guitar and synth tempo suited for a morning run."
    }
  ]
}
```

### Errors and health

All HTTP errors (`400`, `422`, `429`, `503`, `504`) use the same JSON envelope from `HttpExceptionFilter`. Clients should branch on `error.code`:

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

`GET /health` returns `{ "status": "ok", "version": "1.1.0", "uptimeSec": 42 }` without calling Gemini or the catalogs.

## Limits and timeouts

- **Rate limiting:** per-IP sliding window (`RATE_LIMIT_MAX` requests per `RATE_LIMIT_TTL_MS`, default 10 per minute). Behind a reverse proxy, set `TRUST_PROXY_HOPS` (default `1` in production, `0` locally) so rate limits apply per client rather than per proxy.
- **CORS:** only origins listed in `CORS_ORIGINS` are allowed (default `http://localhost:3000`). Provide a comma-separated list of `http://` or `https://` origins, for example `CORS_ORIGINS=http://localhost:3000,https://feltlist.app`. Entries are validated and canonicalized at startup (lowercased scheme/host, single root trailing slash and default `:80`/`:443` ports stripped, duplicates removed); non-root paths, credentials, query strings, fragments, and wildcards (`*`) are rejected.
- **Request deadline:** every `POST /playlists/generate` call runs under a shared deadline (`REQUEST_TIMEOUT_MS`, default 25 s) propagated through `AbortSignal` into catalog and model calls. Partial catalog timeouts degrade gracefully when enough tracks are already resolved; exceeding the full deadline returns `504 REQUEST_TIMEOUT`.

## Stack

Node.js 22+, TypeScript (strict), NestJS 11, LangGraph JS, Gemini (`@langchain/google-genai`), Zod, Swagger/OpenAPI, Vitest and Supertest.

## Development process

The codebase was built with Spec-Driven Development across 19 small specs in [`specs/`](specs/) (`001-deezer-client` through `019-e2e-playlist-flows`). Each feature starts with `requirements.md`, `design.md` and `tasks.md`, then goes through red tests, implementation, checks and review before opening a PR. Details are in [`docs/sdd.md`](docs/sdd.md).

## Running it locally

You need Node.js `>= 22`, `pnpm >= 10` and a Gemini API key (only needed to call `/playlists/generate` live; all tests run offline).

```bash
git clone https://github.com/sebastianmlz/feltlist-agent.git
cd feltlist-agent
pnpm install
cp .env.example .env
```

Set `GEMINI_API_KEY` in the copied file (see [`.env.example`](.env.example) for all variables and defaults), then start the server:

```bash
pnpm dev
```

The API listens on `http://localhost:3001` by default. Environment variables are validated at startup with Zod in `src/config/`.

## Deploy (Vercel Container Runtime)

The repository includes a multi-stage `Dockerfile` and `vercel.json` (`"framework": "container"`, region `iad1`) for Vercel Container Runtime (Fluid Compute).

Required production environment variables in Vercel:

- `NODE_ENV=production`
- `GEMINI_API_KEY=<your-gemini-api-key>`
- `CORS_ORIGINS=https://<your-feltlist-web-domain>` (comma-separated, no trailing slash or wildcards)
- `TRUST_PROXY_HOPS=1` (default in production)
- Optional: `GEMINI_MODEL`, `REQUEST_TIMEOUT_MS`, `MAX_CONCURRENT_GENERATIONS`, `GEMINI_BUDGET_MAX_CALLS`

Verify after deploy: `GET /health` and `GET /health/ready`.

## Tests and evals

The unit suite (854 tests) and E2E suite (44 tests) run offline with mocked boundaries and a guard over `globalThis.fetch`, so they never call Gemini, Deezer or iTunes.

```bash
pnpm lint            # ESLint
pnpm format:check    # Prettier
pnpm typecheck       # tsc --noEmit (strict)
pnpm test            # Vitest unit tests
pnpm test:e2e        # Supertest E2E tests (offline)
pnpm test:hooks      # Agent hook tests
pnpm build           # Production build
pnpm openapi:export  # Export openapi/openapi.json
pnpm eval:playlists  # Offline playlist workflow evals
```

## Project layout

```text
src/
  agent/       LangGraph state, schemas, LLM provider and graph nodes
  catalog/     Deezer client, track matcher, iTunes fallback and catalog service
  playlists/   POST /playlists/generate controller, service and DTOs
  health/      GET /health endpoint
  config/      Zod environment validation
  common/      HTTP exception filter, request ID and shared helpers
  evals/       Offline playlist evaluation runner and comparison CLI
test/          Offline E2E suites and test harness
openapi/       Exported OpenAPI 3.0 schema
docs/          Architecture, SDD workflow, Git workflow and setup guides
specs/         Feature specifications (001 through 019)
```

## Documentation

- [Architecture & Business Rules](docs/architecture.md)
- [Mood Relevance Rubric (Human Eval)](docs/mood-relevance-rubric.md)
- [Spec-Driven Development (SDD) & Multi-Agent Flow](docs/sdd.md)
- [Git Workflow, Issues, Commits & PRs](docs/git.md)
- [Local Setup](docs/setup.md)

## Attribution

- Track metadata, ISRC identifiers, cover artwork and 30-second audio previews come from the [Deezer Public API](https://developers.deezer.com/api).
- Fallback previews and artwork are provided courtesy of [iTunes](https://www.apple.com/itunes/).
- Audio previews are streamed directly from the provider URLs and are never downloaded or cached on the server. Each track includes an `externalUrl` linking back to its source platform.

## License

[MIT](LICENSE)
