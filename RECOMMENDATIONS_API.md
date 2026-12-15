# Recommendations API — plan

## Goal

Let a new system or agent ask "which homes suit **these** criteria, and why?" with no
prior knowledge of this codebase. It discovers the criteria from the API, sends its
own, and gets ranked homes with plain explanations.

Decisions (2026-10-12):

| Question | Decision |
|---|---|
| Transport | One pure core, two thin adapters: an HTTP JSON API (OpenAPI 3.1) and an MCP server |
| Hosting | Local now (`127.0.0.1`); deployable later without a rewrite |
| "Descriptive" | A **self-describing schema** (every criterion, its labels, units, defaults and allowed values) and **explained results** (breakdown, reasons, gaps, relaxation hints). No natural-language parsing: the calling agent turns words into criteria using the schema. |
| User state | **Stateless.** The request carries everything. The server stores nothing per caller. |

Non-goals for v1: writes of any kind (marks, notes, listings), server-side profiles
(that is DATA_ARCHITECTURE's M7), calls to an LLM, and live portal access.

## Why most of the work is a refactor

The ranking pipeline is pure domain code, but it is assembled inside React
(`src/web/App.tsx`, the `resolved → withMarks → available → candidates → scored →
filtered → relaxHints` memo chain):

1. `ProximityIndex` + `applySelection` — distances to the chosen places
2. `withAvailability` — availability overlay
3. `applySameDecisions` — the user's "same home" answers
4. `matchesListing` + `matchesMarkFilter` — filters
5. `scoreListing` — the weighted score
6. `minScore` cut, sort, and `relaxationHints` when nothing matches

If the API built its own copy of this chain, the UI and the API would drift apart.
So step one moves the chain into the domain as named stages. App.tsx keeps its
memoisation by calling the stages one at a time, and the API composes the same
stages. **The same criteria must give the same ranking in the UI and the API**, and
a test enforces it.

## Architecture

```
src/domain/recommend/          pure, no I/O (domain layer)
  pipeline.ts                  the stages above + recommend(snapshot, request)
  criteriaSchema.ts            ONE descriptor for every criterion → validation, /criteria, JSON Schema
  request.ts                   decode + validate a request; resolve preset/defaults → full ScoringConfig etc.
  explain.ts                   per-listing reasons, contributions, gaps, cost summary
  describe.ts                  the self-describing catalogue, findPlaces, and the `scoring` summary
  rankHomes.ts                 context per snapshot; rankHomes, explainHome, compareHomes (response bodies)
  jsonSchema.ts                the request JSON Schema, generated from criteriaSchema

src/api/                       new "api" layer (Node; may use domain, data-layer, storage, node)
  config.ts                    flags/env; refuses non-loopback hosts (no auth layer yet)
  snapshot.ts                  load published listings + reference, build the ProximityIndex once, hot-swap on change
  service.ts                   transport-agnostic handlers: describe, findPlaces, recommend, explain, compare
  http/server.ts               socket-free handler (routes, problems, loopback guard, CORS, limits) + a node:http adapter
  http/openapi.ts              OpenAPI 3.1: requests generated from criteriaSchema, responses checked by tests
  http/docs.ts                 Swagger UI page and a fixed allowlist of swagger-ui-dist assets
  mcp/server.ts                the MCP tools over the same service
  mcp/http.ts                  MCP over Streamable HTTP at POST /v1/mcp (stateless)

scripts/serve-api.ts           npm run api   → http://127.0.0.1:8787/v1 (REST, Swagger, MCP)
```

`tools/architecture/layers.ts` gets an `api` layer:
`api: ["api", "domain", "data-layer", "storage", "node"]`, with packages limited to the
MCP SDK. Nothing imports `api` except the CLI entry points.

### One schema, three outputs

`criteriaSchema.ts` describes each criterion once: key, group, EN/JA labels, unit,
direction (lower or higher is better), type and range, default weight, anchors
(the values that score 100 and 0), and where its allowed values come from (static
or data-derived: cities, layouts, areas, agencies, place ids). From that one
descriptor we get:

- the request **decoder** (with errors that list valid values and "did you mean")
- the **`GET /v1/criteria`** catalogue, filled with live values from the data snapshot
- the **JSON Schema** used by both OpenAPI and the MCP tool input schemas

Exhaustiveness tests fail when a `ScoreParameterKey`, `ListingFeatureKey` or
`ListingFilters` field is missing from the schema. A criterion added to the UI then
cannot silently go missing from the API.

### Data snapshot

- Reads the **published** files (`public/data/listings.json`, `reference.json`, the
  same deduplicated set the UI loads) through `unpackListings` and
  `buildReferenceModel`. The source is a file path today, or a URL when deployed
  (for example the static host's `data/`).
- Builds the `ProximityIndex` once per snapshot: 5,384 listings × the scored
  categories. It is built at startup, not per request.
- **Non-blocking reloads:** when the files change, it builds the new snapshot in the
  background and keeps serving the old one until it is ready, then swaps.
- Every response carries `dataRevision` (reference revision + listings hash) and
  `generatedAt`.
- **One build's pair (2026-12-06).** The two files are written one after the other and
  read independently, so a read between the writes (or a URL whose files were uploaded
  apart) can pair new listings with an old catalogue. When `listings.json` carries
  `referenceRevision` (the catalogue revision it was built beside), a pair that
  disagrees is refused: the last good snapshot keeps serving and the pair is read
  again when either file changes. `npm run check:release` applies the same check to
  `dist/data`. **The published payload does not carry that field yet** (the writer is
  `scripts/build-web-data.ts`), so today a mismatch cannot be detected and passes.

## The request

All fields are optional. Anything omitted falls back to the preset, then to
`DEFAULT_CONFIG` / `EMPTY_FILTERS` / `defaultSelection()`.

```jsonc
POST /v1/recommendations
{
  "preset": "school-run",                       // from GET /v1/presets
  "weights":  { "station": 12, "rentPerM2": 8 }, // partial ParameterWeights
  "features": { "cityGas": { "weight": 3 }, "fixedTermLease": { "weight": 5, "prefer": "avoid" } },
  "anchors":  { "rentZeroScoreAbove": 150000, "walkZeroMinutes": { "station": 15 } },
  "travel":   { "mode": "bicycle", "includeParking": true, "includeHoikuen": false },
  "places":   { "poi2": ["place:mosque:yashio-masjid"], "station": null },   // ids from GET /v1/places
  "filters":  { "cities": ["草加市"], "layouts": ["3"], "rentMax": 130000, "sizeMin": 55,
                "parking": "required", "status": "active", "newOnly": false },
  "state": {                                     // caller-supplied, never stored
    "excludeKeys": ["…"],                        // already seen or rejected
    "marks": { "<listingKey>": "shortlist" },    // enables filters.markFilter
    "duplicateDecisions": [ … ],                 // same shape as the UI's answers
    "availabilityMarks": { "<adKey>": … }
  },
  "ranking": {
    "sortBy": "score",                           // "score" (weighted total) or any criterion key, e.g. "station", "rentPerM2"
    "order": "desc",
    "minScore": 60,                              // cut on the weighted total
    "minPartScores": { "station": 50, "poi1": 40 } // cut on one criterion's 0–100 score
  },
  "page":   { "limit": 10, "offset": 0 },        // limit ≤ 100; offset = nextOffset of the previous page
  "view":   "summary"                            // "summary" | "full"
}
```

`view: "summary"` is the default and keeps results small, which matters to an agent
paying per token. `"full"` adds every attribute, the cost breakdown, photos and source
references.

### Ranked listing by query string

For simple callers (a browser, `curl`, a spreadsheet), `GET /v1/rankings` takes the
same criteria as dotted query parameters and returns the same response:

```
GET /v1/rankings?preset=commuter&weights.station=14&filters.rentMax=120000
               &ranking.sortBy=score&ranking.minScore=55&page.limit=20
```

Both forms go through one decoder, so they accept exactly the same keys and give
exactly the same errors.

## The response

```jsonc
{
  "apiVersion": "1", "dataRevision": "…", "generatedAt": "2026-10-12T…",
  "scoring": {                                    // what was used for every criterion — see below
    "parameters": [ {
      "key": "station", "label": "Nearest station", "labelJa": "最寄駅", "unit": "min",
      "weight": 14, "share": 0.18,                // weight ÷ total of active weights
      "source": "request",                        // "request" | "preset:commuter" | "default"
      "set": "weights.station",                   // the request path that changes it
      "range": { "min": 0, "max": 20, "step": 1 },
      "direction": "lower-is-better",
      "anchors": { "fullScoreAt": 0, "zeroScoreAt": 20, "set": "anchors.walkZeroMinutes.station" },
      "places": { "selection": "nearest of all", "set": "places.station" }
    }, … ],
    "features": [ { "key": "cityGas", "weight": 3, "prefer": "prefer", "source": "request",
                    "set": "features.cityGas" }, … ],   // every feature, weight 0 included
    "travel": { "mode": "bicycle", "speedMPerMin": 250, "detourFactor": 1.3,
                "includeParking": true, "includeHoikuen": false }
  },
  "filters": { … },                               // the resolved filters, defaults included
  "ranking": { "sortBy": "score", "order": "desc", "minScore": 55, "minPartScores": {} },
  "request": { … },                               // canonical request that reproduces this response exactly
  "counts": { "listings": 5384, "afterFilters": 212, "scored": 209, "returned": 10 },
  "results": [{
    "rank": 1, "key": "…", "score": 87.4,
    "home": { "name": "…", "city": "草加市", "area": "金明町", "layout": "3LDK", "sizeM2": 66.2,
              "builtYear": 2009, "rent": 98000, "monthlyTotal": 104000, "status": "active", "isNew": true,
              "urls": ["https://…"], "photo": "https://…" },
    "reasons": [                                  // strongest contributions first
      "6 min walk to Al Sanad School Japan, the nearest private school (scores 49/100, weight 15)",
      "¥1,571 per ㎡ per month (scores 89/100, weight 10)"
    ],
    "concerns": ["Station is a 17 min walk (scores 15/100)"],
    "breakdown": [ { "key": "poi1", "label": "Nearest private school", "value": 6.1, "unit": "min",
                     "score": 49, "weight": 15, "contribution": 12.2, "detail": "Al Sanad School Japan" } ],
    "gaps": ["moveInCost"]                        // criteria skipped for missing data (weight redistributed)
  }],
  "nextOffset": 10,                               // null on the last page
  "relaxationHints": [],                          // when results is empty: "relaxing max rent would give 14"
  "warnings": []
}
```

### Returning the scoring so the caller can tweak it

Every ranking response says exactly which scoring produced it, so an agent can adjust
one knob and ask again without guessing:

- **`scoring.parameters`** lists all 11 numeric criteria, weight 0 included. Each one
  gives its weight, its share of the total, **where the value came from** (the
  request, a preset, or the default), the request path that changes it (`set`), the
  allowed range, its anchors (the values scoring 100 and 0, with their own `set`
  path), and which places it measures to.
- **`scoring.features`** does the same for the qualitative features (32 since the 1st-floor/house score): weight and
  whether Yes or No is preferred.
- **`request`** is the canonical, fully resolved request. Resending it unchanged gives
  the same ranking for the same `dataRevision`. To tweak, the agent edits one path
  (for example `weights.station: 14 → 18`) and resends.
- Each result's **`breakdown`** uses the same keys, so "this home lost on station"
  maps straight to the knob to turn.

The tweak loop: call `describe_criteria`, rank, read `scoring` and each result's
`breakdown`, change `request.<path>`, rank again, and compare the movement.

Errors are RFC 9457 `application/problem+json`, with
`errors: [{ path, message, allowed?, didYouMean? }]`, so an agent can fix its own request.

## HTTP surface (v1)

| Method & path | Purpose |
|---|---|
| `GET /v1` | Entry point: what this API is, links to everything below, data revision |
| `GET /v1/docs` | **Swagger UI**: browse and try every endpoint in the browser |
| `GET /v1/openapi.json` | OpenAPI 3.1, generated |
| `GET /v1/rankings?…` | Ranked homes from query-string criteria (same response as below) |
| `GET /v1/criteria` | The self-describing catalogue: every weight, feature, anchor, filter and travel option, with EN/JA labels, units, defaults and live allowed values |
| `GET /v1/presets` | Built-in presets with descriptions and weights |
| `GET /v1/places?category=&q=&near=lat,lon&limit=` | Look up place ids for `places` (mosques, schools, stations, …) |
| `POST /v1/recommendations` | Ranked, explained results with the scoring used (above) |
| `POST /v1/homes/{key}/explain` | One home in full under the given criteria, even if a filter would hide it |
| `POST /v1/homes/compare` | `{keys: [1–6 keys], criteria: {…}}` side by side, with `sharedGaps` |
| `POST /v1/mcp` | The MCP tools over Streamable HTTP, for clients that connect to a URL |
| `GET /v1/health` (and `/healthz`) | Loaded data revision, load time, last load error; 503 until loaded |

### Swagger / OpenAPI

- `openapi.ts` generates the spec from `criteriaSchema` plus the response types, so
  it cannot drift from what the decoder accepts. Every operation has a summary, a
  description, and **worked examples**: a default ranking, a preset with one tweak,
  a bicycle + parking request, an empty result with relaxation hints, and a
  validation error.
- `/v1/docs` serves Swagger UI with "Try it out" pointed at the local server.
- Swagger UI's assets are served from the `swagger-ui-dist` npm package (5.33.0, pinned),
  not a CDN, so the docs work offline and the page makes no outside requests. Only the
  `api` layer may use it. It depends on `@scarf/scarf`, whose install script reports
  installs to Scarf's analytics service; `package.json` turns that off
  (`"scarfSettings": {"enabled": false}`), and it was installed with `--ignore-scripts`.
- A test checks the spec is valid OpenAPI 3.1, and that every example in it passes
  the real decoder and matches the real response shape.

### MCP tools (same service)

`describe_criteria`, `list_presets`, `find_places`, `rank_homes`, `explain_home`,
`compare_homes`. `rank_homes` returns the same `scoring` and `request` blocks, so an
agent can tweak and re-rank in a loop. Each tool description says when to use it,
and the server's `instructions` give the workflow (rank → tweak `request` → rank
again, with `find_places` for specific places). `rental://criteria` and
`rental://presets` expose the catalogue and presets as resources.

- **`describe_criteria` is no longer the first call (2026-12-15).** The instructions
  used to send every agent there first, but an agent's client has already shown it
  `rank_homes`'s input schema (38 kB), and the catalogue (42 kB, about 12,000 tokens)
  repeats it field for field. What only the catalogue has is the values the data
  allows for `filters.cities`, `filters.areas` and `filters.agencies`; the tool's
  description and the instructions now say to call it for those. A misspelt city is
  already answered with the allowed list and a "did you mean".
- **One tool result carries at most 60,000 characters (`MAX_RESULT_CHARS`).** An
  agent's client refuses a larger one before the model reads it: Claude Code stops at
  25,000 tokens, and did refuse this server's ten-home `view: "full"` page (150,000
  characters); `page.limit: 50` was 183,000. So `rank_homes` stops a page at the homes
  that fit (about 14, or 3 in the full view; always at least one), sets `nextOffset`
  to the first home left out and adds a warning naming it. The homes and their order
  are the HTTP API's; only the page is shorter, and a page that fits is unchanged.
  `compare_homes` takes 4 homes here (`MCP_COMPARE_HOMES`), not the HTTP API's 6: each
  is explained in full at about 13,000 characters, and a comparison that still does not
  fit is a 400 on `keys` saying how many do. The HTTP API has no such limit: its
  callers are programs.

- Built on the SDK's low-level `Server` (`@modelcontextprotocol/server` 2.5.0):
  `McpServer` only takes Standard Schema (zod and the like), and ours are the
  generated JSON Schema, so `rank_homes`'s input schema *is*
  `requestJsonSchema()`. All tools are annotated read-only and closed-world.
- Each result is both `structuredContent` and JSON text. A bad request or data still
  loading comes back as an `isError` result with the same field errors as HTTP (the
  agent can fix and retry); an unknown tool is a protocol error; internal failures
  say only "see the server log".
- The server answers at once and loads data in the background (about 2 s); until
  then tools say "still loading".
- To keep responses affordable for agents, the summary view details only the
  *weighted* yes/no features in `scoring.features` and names the rest in
  `unweightedFeatures` (with the path pattern that turns one on); `view: "full"`
  details all of them. That cut a three-home response from 25 KB to 19 KB. A weight-0
  feature's `prefer` setting then shows only in the `request` echo. This changed the
  v1 HTTP response before anything consumed it; from now on v1 changes are additive.
- Tool inputs describe the full request schema once, on `rank_homes`; `explain_home`
  and `compare_homes` take `criteria` as "the same object", which keeps `tools/list`
  about 37 KB instead of 100 KB (most of it is `rank_homes` describing all 139 fields). Weights and features carry no schema `default`
  (a preset replaces them, so a client filling in defaults would override it); the
  default is stated in each description instead.
- **Two protocol eras at one URL (2026-12-15).** `POST /v1/mcp` answers MCP
  2026-07-28 and, as before, 2025-11-25 and earlier. A 2026-07-28 request names its
  revision in its own `_meta` and needs no `initialize` handshake; the SDK's
  `createMcpHandler` answers it, checks the `Mcp-Method` and `Mcp-Name` headers
  against the body (JSON-RPC -32020 when they disagree, -32022 for a revision it does
  not speak), answers `server/discover`, and adds `resultType`, `ttlMs` and
  `cacheScope` to results. The tool list, the resource list and `server/discover` say
  they may be kept for 5 minutes by anyone (`public`): they are the same for every
  caller and change only with a new build. Reading a resource keeps the default (do
  not cache), since its content follows the data. A request without the `_meta`
  claim is an older client's and goes to the stateless transport it always had; the
  SDK's own fallback for those clients answers as an SSE stream, so `mcp/http.ts`
  routes them itself (`isLegacyRequest`) to keep the JSON answer. `subscriptions/listen`
  is answered "Method not found": its answer is a stream that stays open, and nothing
  here changes while a client could be listening. The tools, their results and their
  errors are the same in both eras: one `createMcpServer` serves either. Tested with
  the v2 SDK's client opening each way (the 2025 handshake, a `server/discover` probe,
  and 2026-07-28 only).
- **Moved from `@modelcontextprotocol/sdk` 1.32.2 to the v2 SDK (2026-12-15).** v1
  speaks 2025-11-25 at most and is promised fixes only for six months after v2's
  release of 2026-07-27. v2 is `@modelcontextprotocol/server` in the `api` layer and
  `@modelcontextprotocol/client` in tests only. It brings 4 packages into production
  (itself, its core, `@opentelemetry/api` and zod 4.6.7, which v1 already used) where
  v1 brought 91, none with an install script. What changed in the code: handlers are
  registered by method name (`"tools/call"`) instead of by schema object,
  `McpError`/`ErrorCode` became `ProtocolError`/`ProtocolErrorCode`, and an unknown
  resource is the SDK's `ResourceNotFoundError` (-32602 with the URI in `data`).
- **One transport (2026-10-13):** `POST /v1/mcp` on the HTTP server speaks Streamable
  HTTP through web-standard requests and responses, so it fits the socket-free handler.
  Stateless: each request gets its own MCP server over the shared snapshot and a JSON
  answer, with no session id and no SSE stream (GET and DELETE answer 405). It is a
  data endpoint, so the rate limit, 64 kB body cap and the loopback Host and
  client-address checks apply. A request that names an `Origin` the server does not
  serve (not its own, not in `API_CORS_ORIGINS`) is answered 403, as the transport
  requires of a server; the REST routes answer it without the CORS headers, as before.
  One JSON-RPC message per request: batches (dropped from MCP in
  2025-06-18) let one rate-limited request ask for ~100× the work, and a batch holding
  a request and its own cancel never answered, holding the connection; they get a
  JSON-RPC -32600. A tool whose ranking is stopped at the ranking deadline gets HTTP 504
  (JSON-RPC -32001) at once, and a request the MCP transport has not answered within 10 s
  gets the same 504 then (see "Request cost" below). Tested with the SDK's
  HTTP client both in memory and against the live server. The stdio server
  (`scripts/mcp.ts`, `.mcp.json`) and a `dist/mcp/` package were removed: HTTP is
  the one way in, so an agent needs `npm run api` running.

#### Connecting an agent

With `npm run dev` running, point any MCP client at `http://localhost:5173/api/v1/mcp`
(or `http://127.0.0.1:8787/v1/mcp` with `npm run api`):

```bash
claude mcp add --transport http rental-recommendations http://localhost:5173/api/v1/mcp
```

```json
{ "mcpServers": { "rental-recommendations": { "type": "http", "url": "http://127.0.0.1:8787/v1/mcp" } } }
```

There is no auth layer, so this works from this machine only: the API answers
requests addressed to localhost from a loopback address, and nothing else.

## Local now, deployable later

- **In the dev server (2026-10-13):** a Vite plugin (`vite.config.ts`,
  `src/api/http/devServer.ts`) mounts the same handler at `/api` in `npm run dev` and
  `npm run preview`, so one command serves the site and the API on one origin:
  `/api/v1` (REST), `/api/v1/docs`, `/api/v1/mcp`. It ranks the data that server
  serves (`public/data`, or `dist/data` for the preview), loading it in the
  background; bad `API_*` settings leave the site running and log why the API is not
  mounted. The handler takes a `mountPath`, so links and redirects include `/api`.
  The built `dist/` stays static and has no API. `npm run api` still runs it alone.
- **No auth layer yet (decided 2026-10-13).** The API is hosted locally for testing.
  Bearer tokens (`API_TOKENS`) were built and then removed, so that auth can be
  designed collectively later as one layer. Until then the API is localhost-only:
  it refuses to start on any non-loopback host, and answers only requests whose Host
  names this machine **and** whose connection comes from a loopback address
  (127.0.0.0/8, ::1, or their IPv4-mapped form). Anything that reaches it from
  elsewhere, or a deployment, waits for that layer.
- **The dev server is on the network; the API in it is not (fixed 2026-12-06).**
  `npm run dev` and `npm run preview` listen on every interface so a phone can open
  the site. The mounted API used to skip the Host check there (`anyHost`), so any
  device on the network could call it. That option is gone: the same two checks run
  wherever the handler is mounted. Another device gets 421 (its Host is the machine's
  LAN address) or 403 (it names localhost in Host but connects from elsewhere).
  Vite's own CORS middleware is off (`server.cors: false`, `preview.cors: false`): it
  ran before the API, answered every `/api` preflight itself and let any localhost
  page read the API, so `API_CORS_ORIGINS` had no effect in dev. The site is
  same-origin and needs none.
- Defaults: bind to `127.0.0.1:8787`, read-only.
- Config by env: `API_HOST` (loopback only), `API_PORT`, `API_DATA` (a directory or an
  http(s) URL), `API_CORS_ORIGINS`, `API_RATE_LIMIT`, `API_RANK_TIMEOUT_MS` (the ranking
  deadline, default 5000), `API_RANK_WORKER` (`0` ranks in-process, with no deadline).
- Request body cap (64 kB, also for a chunked body with no Content-Length: the answer
  is 413, the rest is discarded for 2 s and the connection then closed), `limit` ≤ 100,
  a per-address rate limit, and timeouts on *receiving* a request (10 s for the
  headers, 15 s for the whole request).
- **Request cost.** One ranking of the 7,054 published homes takes about 225–300 ms
  (distances to the chosen places ~80 ms, scoring ~140 ms). An empty result used to run
  the pipeline again for every filter that could be relaxed (410 ms for four hints, up
  to sixteen filters); the hints are now counted in the one pass, each home scored at
  most once, so the worst request costs about one ranking (100–300 ms measured).
- **Ranking deadline (2026-12-06).** Ranking is synchronous, so on the main thread no
  timer could fire while one ran. The four operations that rank (`GET /rankings`,
  `POST /recommendations`, `/homes/{key}/explain`, `/homes/compare`, and the MCP tools
  `rank_homes`, `explain_home`, `compare_homes`) now run in one worker thread
  (`src/api/ranking.ts`, `rankingWorker.ts`); everything else (health, criteria,
  presets, places, docs) answers from the main thread, also while a ranking runs. What
  is enforced, in `npm run api` and in `npm run dev`/`preview` alike:
  - A ranking that runs longer than `API_RANK_TIMEOUT_MS` (default 5000 ms; the
    measured worst case is ~300 ms) is stopped by terminating the worker, and answered
    504: a problem (`"title": "Ranking timed out"`) over REST, HTTP 504 with JSON-RPC
    -32001 over MCP. (`npm run api` starts the worker as the data loads; the dev server
    starts it with the first ranking.) A new worker is started at once (~40 ms) and loads the current
    snapshot (~85 ms) plus one untimed warm-up ranking, so the next request is timed
    against warm code.
  - Rankings run one at a time and queue meanwhile. One that has not started within
    twice the deadline is answered 503 (`"title": "Busy"`, `Retry-After: 1`) without
    disturbing the one running, as is one that finds 32 already waiting. Requests queued
    behind a stopped or crashed worker keep their place and run on the new one. So a
    ranking request is answered within about three times the deadline.
  - A worker that crashes or exits fails only the ranking it was running (500, cause in
    the log) and is replaced; the server stays up.
  - Loading stays on the main thread (`snapshot.ts`: single-flight, the last good
    snapshot kept on failure). Each snapshot keeps the two files' bytes in a
    SharedArrayBuffer; the worker is handed them (no copy) for each new revision and
    builds its own context, dropping its old one first. So the main thread holds its
    snapshot plus the ~24 MB of bytes, and the worker one more context: about 150–215 MB
    more resident memory than in-process, measured on the published data.
  - The ranking cache (`rankHomes.ts`, the last four results per context for a minute)
    lives in the worker, so it starts empty after a reload or a restart. A result's age
    is measured in the requests' own time: paging through a ranking, then explaining or
    comparing its homes within a minute, runs the pipeline once.
  - Overhead per ranking: none measurable (median 272.5 ms in the worker against 274.7
    ms in-process for a plain `POST /recommendations`, 30 runs each).
  - **Not enforced** when rankings run in-process: with `API_RANK_WORKER=0`, if the
    first worker cannot start at all (the log says so: "the … ms deadline is not
    enforced"), and for a snapshot assembled in memory without file bytes (tests). A
    ranking then runs to completion, and the 10 s MCP limit fires only after it returns.
  - Under `npm run api` (tsx) the worker inherits tsx's loader; inside Vite's dev server
    and vitest it is started with `--import tsx`. Both checked live: 504 after 50–55 ms
    with a 50 ms deadline while `/health` kept answering in 1 ms, and with a 300 ms
    deadline a 504, a restart, then 200s.
- CORS: `API_CORS_ORIGINS` origins may send `Content-Type`, `Accept`,
  `Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Mcp-Session-Id` and
  `Last-Event-ID`, and may read
  `Retry-After`, `Allow` and `Mcp-Session-Id`.
- Stateless and read-only, so it scales horizontally and caches safely. A deployment
  is just "run `npm run api` with env + the published data".
- Only requests whose Host names this machine are answered (421 otherwise), so a web
  page cannot reach the local API by rebinding its own domain; and only from a
  loopback client address (403 otherwise).
- The rate limit keys clients by IPv4 address or IPv6 /64, in a capped table.
- Accepted trade-off: at most 256 connections, so 256 slow clients can hold every slot
  for ~10 s at a time. A public deployment should sit behind a proxy that limits
  connections per address.
- Deploying it to a hosting provider, or exposing it to other teams, may need an
  internal **External Service Review** first. Nothing in v1 calls an outside service.

## Phases

Each phase leaves `npm test`, `npm run typecheck` and `npm run build` green and can
be reverted on its own.

1. **Extract the pipeline** into `src/domain/recommend/pipeline.ts`. App.tsx calls
   the stages and keeps its memoisation; there is no behaviour change. Tests: stage
   unit tests, and a parity test on the published listings that `recommend()` gives
   exactly what the old inline App.tsx pipeline gave (presets, tight filters, bicycle,
   place selection, marks, duplicate answers, availability marks, relaxation hints).
   **Done 2026-10-12.**
2. **Schema, request, explain, describe** (pure). Tests: exhaustiveness, decoder
   errors, preset/default resolution, sorting by total or by one criterion, per-criterion
   minimums, the `scoring` block (every criterion present, `source` correct, resending
   `request` reproduces the ranking), explanation wording, and **parity** (UI pipeline
   vs `recommend()` give the same order and scores for fixture criteria).
   **Done 2026-10-12**, after two review rounds (query-string prototype pollution, hint
   counts, the state echo and merged-home lookup among the fixes; the query decoder was
   fuzzed with 5,000 hostile inputs).
3. **HTTP API**: snapshot loader with non-blocking reload, router, problem+json,
   `GET /v1/rankings` + `POST /v1/recommendations`, generated OpenAPI with examples,
   Swagger UI at `/v1/docs`, `npm run api`, `api` layer rules. Tests: in-process
   server tests on fixtures (no live data, no network), GET and POST give identical
   results, OpenAPI validity, and every spec example passes the decoder.
   Built: the handler is socket-free (tests need no port), real responses from every
   endpoint are validated against the documented schemas, and Swagger UI's "Try it
   out" was checked in a browser. **Done 2026-10-12**, after two security review rounds
   (DNS rebinding via the Host header, load errors leaking local paths, a rate limit
   keyed by a client-chosen header, a lockout of token holders through the limiter cap,
   malformed targets, slow-header timeouts).
4. **MCP server**: tools over `service.ts` (first on stdio, now HTTP only at `/v1/mcp`).
   Tests: tool list and schemas, and a `rank_homes` round trip over in-memory
   transport. **Done 2026-10-12.** Also checked over real stdio with the SDK's own
   client: connect, wait for data, describe, rank, tweak one path, re-rank, a typo,
   explain, places, resources and an unknown tool. The SDK is pinned at 1.31.0, the
   first release without the OAuth-client credential advisory affecting < 1.31.0
   (13 days old; its dependencies match 1.30.1). None of its 91 packages has an
   install script. **2026-12-06:** moved to 1.32.2 for four advisories against
   ≤ 1.31.0 (one request within the size limit could exhaust memory during validation,
   among them); `npm audit fix` took the SDK's own dependencies (body-parser,
   @hono/node-server, hono, zod, qs, fast-uri, ip-address, cross-spawn) to fixed
   releases. `npm audit` reports nothing, with or without dev dependencies.
5. **Docs and hardening**: README section with curl and MCP examples; auth, CORS,
   limits and rate limiting, the URL data source, and a startup guard for
   non-loopback hosts. **Done 2026-10-13.** Auth, CORS, limits and the loopback
   guard landed in Phase 3. `API_DATA` / `--data` also takes an `http(s)://…/data/`
   URL (e.g. the deployed static site): HEAD with ETag / Last-Modified finds changes,
   so unchanged files are not downloaded again; without validators the files are read
   and compared before the distance index is rebuilt (always, so a touched file or a
   CDN node's own ETag costs a download but no rebuild); a server refusing HEAD falls
   back to the same; a failed fetch is retried on the next check, while bad content
   waits for the files to change; 60 s timeout and a 100 MB cap per file; no
   credentials or query strings in the URL. Checked against the built site served locally: the same data revision as
   reading `public/data` from disk. (A repository `.mcp.json` for the
   stdio server was added here and removed on 2026-10-13 with stdio.)

## Risks and open points

- **Listing key stability.** `listingKey` is `id ?? name|address|rent`. All 5,384
  published listings have an `id` today, but it is a merged-row id: a merge or
  re-post can change it, and a caller's `excludeKeys` or `marks` would go stale.
  Consider exposing the property document id (`data/properties/`), which is stable
  across portals and re-posts, as the API's primary key, with `listingKey` as an
  alias. Seen 2026-10-12: SUUMO ids are built from content, so the top home's key
  `suumo-エステートナカムラ-3DK-70000` still says ¥70,000 after its rent moved to
  ¥72,000. The key held, but a re-scrape after a rent change can mint a new one.
- **New dependencies** (libraries, not services; allowed only in the `api` layer):
  `@modelcontextprotocol/server` for MCP (`@modelcontextprotocol/sdk` until
  2026-12-15), and `swagger-ui-dist` for the docs page (added
  in Phase 3, with Scarf install telemetry off). The
  MCP alternative is a hand-written stdio JSON-RPC (~150 lines). Loading Swagger UI
  from a CDN would avoid the package, but the docs would need the internet and the
  page would make outside requests.
- **Explanation wording** lives in the domain layer and is English-first. JA labels
  are already in the schema; JA reasons can come later via `lang=ja`.
- **Custom listings** (added by hand in the UI) are out of scope for v1; callers rank
  published data only.
- **`CURRENT_YEAR`** in scoring is evaluated at module load. A long-running server
  needs it read per request (or per snapshot) so building ages roll over at New Year.
