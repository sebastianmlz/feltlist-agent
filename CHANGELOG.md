# Changelog

All notable changes to `feltlist-agent` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-30

Post-MVP backend hardening, operational maturity, API contract guarantees, and evaluation reliability release (epic `#124`, specs `020`–`029`).

### Added
- **Deadline budgets and client disconnect cancellation (`020-deadline-budget-and-cancellation`):** reserved assembly budget during iTunes fallback, bounded `fill_gaps` retry timeout preserving valid first-pass tracks, and automatic graph cancellation on premature HTTP client disconnect.
- **Credited artist exclusions and strict clean previews (`021-filtering-and-clean-policy`):** shared `feat.` / `ft.` credited artist extraction across filtering and evals, and strict `explicit === false` requirement for iTunes audio previews in clean playlists.
- **Additive API contract and OpenAPI validation (`022-api-contract-and-openapi`):** additive `fulfillment` status (`complete` / `partial` with unmet target details), `metrics.retryOutcome`, unified Unicode code-point prompt length limits, documented `429` (`RATE_LIMITED` vs `LLM_QUOTA_EXCEEDED`) and `500` responses, and offline E2E validation against `openapi/openapi.json`.
- **Production structured logging and stage metrics (`023-production-logging-and-stage-metrics`):** `AsyncLocalStorage` `requestId` correlation, allowlisted JSON logs stripping query params and upstream free-text in production, and bounded per-stage latency and degradation metrics.
- **Global concurrency, shared Gemini budget, and Deezer cooldown (`024-concurrency-and-provider-rate-limits`):** per-process `MAX_CONCURRENT_GENERATIONS` admission guard (`503 CAPACITY_EXCEEDED`), shared Gemini call budget, and bounded Deezer cooldown on `429`/quota responses.
- **Combined-fit event loop budget (`025-combined-fit-event-loop-budget`):** reproducible offline benchmark (`pnpm bench:fit`) and TypedArray bounded-work optimization for `chooseSubset`.
- **Evaluation reliability and HTTP parity (`026-evals-reliability-and-parity`):** provider-boundary Gemini call tracking on failed runs, shared HTTP deadline semantics in evals, dual-identity duplicate checks, and case-definition fingerprint warnings in `eval:compare`.
- **Catalog and config hardening (`027-catalog-and-config-hardening`):** distinction between empty vs all-invalid Deezer payloads (`503 CATALOG_UNAVAILABLE`), ISO 3901 ISRC validation before deduplication, zero-duration track exclusion policy, and `CORS_ORIGINS` URL canonicalization.
- **Operational maturity and final attribution (`028-operational-maturity-and-attribution`):** graceful shutdown drain (`AppShutdownService`), `GET /health/ready` readiness probe, and surviving-track media attribution separated from batch activity.
- **Human mood relevance rubric (`029-mood-relevance-rubric`):** versioned human mood relevance rubric, disagreement policy, and side-by-side comparison CLI integration without extra Gemini calls.
- **Catalog smoke CLI (`#97`):** `pnpm smoke:catalog` script for manual live Deezer/iTunes verification.

### Fixed
- **Track matcher live/subtitle variants (`#96`):** tightened matching against unintended live and subtitle track variants.

### Changed
- Updated NestJS, SWC, ESLint, and dev dependencies (`#132`–`#136`).

## [1.0.0] - 2026-12-26

First public MVP release of `feltlist-agent`, with the frozen OpenAPI 3.0 contract at `openapi/openapi.json` for `feltlist-web`.

### Added

#### Music Catalog (Phase 1)
- **Deezer Public API client (`001-deezer-client`):** flat-query search (`GET /search?q=<artist> <title>&limit=3`) with ISRC extraction, timeouts, retries and structured error mapping.
- **Local track matching (`002-track-matcher`):** title and artist normalization, variant filtering (live, remix, acoustic, karaoke, instrumental), and local scoring.
- **iTunes Search API fallback (`003-itunes-fallback`):** rate-limited (~20 req/min) fallback for missing 30-second previews or cover artwork, with silent degradation on timeouts and `429` responses.
- **Catalog service (`004-catalog-service`):** concurrent candidate resolution (`CATALOG_CONCURRENCY`), ISRC deduplication and provider attribution tracking.
- **Clean version preference (`005-clean-version-preference`):** selects non-explicit variants when clean tracks are requested.

#### LangGraph Agentic Core (Phase 2)
- **State and Zod schemas (`006-agent-state-schemas`):** typed LangGraph state annotation, constraint schemas and tolerant LLM output parsing.
- **Gemini LLM provider (`007-llm-provider`):** `@langchain/google-genai` wrapper with Zod `withStructuredOutput` and quota/availability error mapping.
- **`plan_and_propose` node (`008-plan-and-propose`):** extracts constraints from free-text prompts and proposes candidate tracks with a 40% buffer.
- **`resolve_catalog` node (`009-resolve-catalog`):** resolves proposed candidates against Deezer and iTunes inside the graph.
- **`validate_and_fit` node (`010-validate-and-fit`, `011-duration-popularity-fit`):** enforces `allowExplicit === false`, fits duration (`±5%`), exact count or default `10–15` tracks, balances popularity via Deezer `rank`, and calculates remaining gaps.
- **Graph wiring and bounded retry (`012-playlist-graph`, `013-fill-gaps-loop`):** compiles the 5-node LangGraph workflow with a conditional `fill_gaps` retry capped at `retryCount < 1` (at most 2 LLM calls per request).
- **`assemble_response` node (`014-assemble-response`):** builds the final playlist payload with up to 4 unique `coverCollageUrls`, applied constraints, provider attribution and execution metrics.
- **Offline playlist evals (`015-playlist-evals`):** deterministic evaluation runner (`pnpm eval:playlists`) and comparison CLI (`pnpm eval:compare`), with optional LangSmith tracing blocked in production.

#### Public HTTP API, Hardening & Verification (Phase 3)
- **`POST /playlists/generate` (`016-generate-playlist-endpoint`):** NestJS controller, `class-validator` DTOs, unified error envelope (`HttpExceptionFilter`), Swagger UI (`/docs`) and exported OpenAPI 3.0 schema (`openapi/openapi.json`).
- **Rate limiting and CORS (`017-rate-limiting-and-cors`):** per-IP sliding-window throttling (`@nestjs/throttler`), strict `CORS_ORIGINS` allowlist and configurable `TRUST_PROXY_HOPS`.
- **End-to-end timeouts and graceful degradation (`018-timeouts-and-degradation`):** request-level deadline (`REQUEST_TIMEOUT_MS`, default 25 s) propagated via `AbortSignal`, global Deezer concurrency semaphore, partial-degradation handling and `504 REQUEST_TIMEOUT`.
- **Offline E2E suite (`019-e2e-playlist-flows`):** 44 Supertest E2E tests (alongside 854 unit tests) running 100% offline with a zero-network guard over `globalThis.fetch`.
- **Documentation (`#18`):** updated `README.md` with light/dark LangGraph architecture SVG, API examples, setup instructions and Deezer/iTunes attribution.
