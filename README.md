# Soka Rental Scorer — 草加市・越谷市・川口市賃貸スコアラー

A weighted scoring tool for comparing rental homes in **Soka City**,
**Koshigaya City**, and nearby **Kawaguchi City**, Saitama, Japan. Kawaguchi's
eastern/northern neighbourhoods can be close to Al Sanad School. Koshigaya's
southern wards (蒲生・新越谷) and the 北越谷 area sit close to both POIs and
offer strong rent/size options, so all three cities are searched. **Katsushika
Ward** (葛飾区, Tokyo), just south of Yashio and Misato, is searched as well.
Cities live in `src/collectors/shared/targetCities.ts`.

Every listing is scored 0–100 across numeric proximity/cost/size parameters
plus any qualitative property features the user chooses. Every captured source
feature is retained and presented with English + Japanese labels; each feature
has an independent user-adjustable weight (0 means display but do not score),
and can prefer either Yes or No. Unknown is never silently treated as No.

Built with **React 19 + TypeScript + Vite**. No backend — reference data and
listings are static JSON, geocoding and enrichment happen offline via scripts.
Other systems and agents can rank the same data by their own criteria through an
optional, read-only [recommendations API](#recommendations-api-for-other-systems-and-agents)
(HTTP and MCP).

**Refresh operations:** see [REFRESH.md](REFRESH.md) for the current bounded,
checkpointed workflow and the latest recovery results. Numeric examples below
include historical dataset snapshots, not live inventory guarantees.

## Quick start

```bash
npm install
npm run dev        # http://localhost:5173, with the API at /api/v1 (Swagger: /api/v1/docs)
```

```bash
npm test           # unit tests for the scoring engine and geo math
npm run build      # data:web + typecheck + production build + release check → dist/
npm run check      # typecheck + tests + build: what CI runs (.github/workflows/check.yml)
npm run rank       # print the current top listings in the terminal
npm run rank -- -n 30
```

## From a ranking to a decision

The ranking says which homes fit. These say what to do about them today.

### Today: what changed

The strip above the map counts, among the homes your filters show:

- **New homes** since the data you last acknowledged. *Mark all seen* moves
  that line to the newest home held; until you have used it, the "new" window
  from the filters stands in. It is measured against the data, not the clock,
  so a refresh that lands an hour after a visit still counts as new.
- **Deals**: undecided homes asking 15% or more under similar homes (below).
- **Undecided homes**: everything matching with no decision mark.
- **Homes you were pursuing that look taken**: shortlisted or applied-for homes
  now sold, rented out or likely rented, even when a filter hides them, each
  with *mark taken*.
- **Viewings** booked in your notes, from today on.

Each count opens **Review** on exactly those homes.

### Market check: is this rent cheap for this home?

The rent criteria score against fixed anchors; they cannot say whether ¥98,000
is cheap *for an 80 ㎡ house five minutes from a station*. The market check
does, from the listings themselves (`src/domain/marketRent.ts`): a fit of rent
against floor area, age, station walk, rooms, building type and location,
corrected by what the nearest similar homes ask.

- **vs market** column: the asking rent against that estimate (`−12%`). Click
  the header to put the best deals first.
- **DEAL** badge at 15% or more under; nothing is called a deal where a home
  has few neighbours to compare with (the figure shows as `~−12%`).
- **Market check** in the open row: the estimate and the homes it leans on.

It is an estimate, not an appraisal: leaving each home out of its own
neighbours and its copies on other portals, half of the published homes ask
within 8% of it and nine in ten within 24%. Addresses are geocoded to the 丁目, so "same neighbourhood" means
the same block of addresses, not the same building. A wide gap is worth a
look and worth a question: a fixed-term lease, a tired building or a busy road
can explain it.

### Review: one home at a time

**Review them** opens a full-screen card for each home: photos, the facts, the
score with what helps and hurts it most, the market check, your note, and the
portal links. Decide with one key or one tap and it moves on:
<kbd>S</kbd> shortlist · <kbd>X</kbd> not interested · <kbd>F</kbd> no
foreigners · <kbd>→</kbd>/<kbd>J</kbd> skip · <kbd>←</kbd>/<kbd>K</kbd> back ·
<kbd>U</kbd> undo · <kbd>Esc</kbd> close. On a phone, swipe to move and use the
buttons along the bottom. The queue is fixed when it opens, so a decision never
makes it jump.

### Inquiry draft (日本語)

An open row offers **✉ Inquiry draft**: a polite Japanese message to the agency
for that home, with an English gloss of what it says. Tick what to ask (still
available, whether a foreign tenant is accepted, a viewing on the date in your
note, the move-in costs, parking, move-in date), fill in *About you* once, and
copy it into your mail or the portal's form. A UR room is addressed to UR and
skips the agency questions. Nothing is sent from the page.

### Backup & sync

Marks, notes, the compare list, duplicate answers, presets and custom listings
live in one browser. **Backup & sync** (bottom of the sidebar) downloads them
as a file, or copies them as text, and reads such a file back:

- **Merge into mine** (the default) adds the file's decisions to yours. Where
  both have a note on a home the newer one is kept; where both have a mark the
  file's is. Everything else of yours stays. Tick *Also take their weights,
  filters and places* to adopt those too.
- **Replace mine** overwrites what the file contains.

What an import would change is listed before anything is written. This is how
a phone and a laptop, or two people, keep one shortlist.

### On a phone

Up to 900 px wide the homes come first and the filters, weights and places are
a drawer behind **⚙ Filters & weights**; a phone that has not chosen its
columns starts with the compact set. An open row's details stay within the
screen however wide the table is.

## Static site

The dashboard needs no server. `npm run build` writes a self-contained static
site to `dist/`, and `npm run check:release` (the last build step) refuses to
pass anything else:

| Path | What it is | Changes when |
| --- | --- | --- |
| `index.html` | The page | the app changes |
| `assets/` | The app bundle (hashed JS and CSS, no theme colours) | the app changes |
| `themes/default.css` | The theme: the interface and map colours, the page font, the radius | the look changes |
| `data/` | `listings.json`, `reference.json` and `ur-rooms.json` | data is committed |

The check also holds each part to a size budget (`SIZE_BUDGETS` in
`scripts/check-release.ts`: 1 MB of JavaScript, 30 MB of listings, and so on,
uncompressed), so a field published by mistake or a dependency bundled whole fails
the build instead of reaching a phone; and it refuses a `listings.json` built beside
another reference catalog than the `reference.json` shipped with it, when the
listings say which they were built beside.

Upload `dist/` as-is to any static host. Every URL is relative, so it works
from a domain root or a sub-path (`https://example.com/rentals/`) with no
rebuild. Serve a sub-path with its trailing slash (or redirect to it): from
`/rentals` without one, the browser resolves `./assets/` against the domain
root.

- **Data** stays in Git: refresh, commit `data/`, and rebuild. The page
  revalidates its JSON on every load, so a redeploy shows up without cache
  busting.
- **Your marks, notes, compare list, presets, custom listings and duplicate
  answers** stay in the visitor's browser (`localStorage`). They are never uploaded, and they do not
  follow you to another browser or device.
- **Theme**: `index.html` links `themes/default.css` separately from the app.
  To match a host site, replace that file, or define the same `--rs-*`
  properties in the host's own stylesheet. The file lists them all, with the
  core ones first. The red → green score scale is not themed: it encodes the
  score itself (`scoreColor` in `src/domain/scoring.ts`).
- **Sharing a page with a host stylesheet**: the app's styles are scoped to
  `.rs-app` and never reach the host's elements. Inside it, a host's bare
  element rules (`body {…}`, `button {…}`, `* {…}`) are reset. Stronger host
  selectors (`a:hover`, `input[type=checkbox]`, ids, a full reset such as
  Bootstrap Reboot) can still reach in, so share the host's theme properties
  with this page rather than its whole stylesheet.
- **Outside requests**: listing photos load straight from the portals, and the
  map links open Google Maps. Nothing else leaves the page.

## Recommendations API (for other systems and agents)

Ranks the published homes by a caller's own criteria and explains every score, over
HTTP (with Swagger UI) or MCP. It reads the same `public/data/` files the dashboard
loads, so the same criteria give the same ranking as the UI. Nothing a caller sends
is stored. Design notes: [RECOMMENDATIONS_API.md](RECOMMENDATIONS_API.md).

`npm run dev` (and `npm run preview`) serve it beside the site, at
`http://localhost:5173/api/v1`: Swagger UI at `/api/v1/docs`, MCP at `/api/v1/mcp`.
To run it on its own:

```bash
npm run api        # http://127.0.0.1:8787/v1 — Swagger UI at /v1/docs
```

```bash
curl -s 'http://127.0.0.1:8787/v1/criteria'                       # every field you can set
curl -s 'http://127.0.0.1:8787/v1/rankings?preset=commuter&weights.station=14&filters.layouts=3&page.limit=5'
curl -s http://127.0.0.1:8787/v1/recommendations -H 'content-type: application/json' \
  -d '{"travel":{"mode":"bicycle","includeParking":true},"filters":{"parking":"required"},"ranking":{"minPartScores":{"poi2":40}}}'
```

Every ranking returns `scoring` (each criterion's weight, share, anchors and places,
where each value came from, and `set`, the request path that changes it) and
`request`, the fully resolved request: resend it, or change one path to tweak. Errors
are RFC 9457 problems that name each field to fix, with a "did you mean".

**Agents (MCP).** Tools `describe_criteria`, `list_presets`, `find_places`,
`rank_homes`, `explain_home` and `compare_homes`, over HTTP (Streamable HTTP,
stateless, guarded like the rest of the API), for clients that speak MCP 2026-07-28
and for those that speak 2025-11-25 or earlier. A tool result stays under 60,000
characters so an agent can read it: a longer `rank_homes` page stops early and
`nextOffset` continues it, and `compare_homes` takes 4 homes. Point any MCP client at
`http://localhost:5173/api/v1/mcp` while `npm run dev` runs, or at
`http://127.0.0.1:8787/v1/mcp` with `npm run api`:

```bash
claude mcp add --transport http rental-recommendations http://localhost:5173/api/v1/mcp
```

| Setting | Default | |
|---|---|---|
| `--host` / `API_HOST` | `127.0.0.1` | Loopback only (there is no auth layer yet) |
| `--port` / `API_PORT` | `8787` | |
| `--data` / `API_DATA` | `public/data` | A directory, or an `http(s)://…/data/` URL such as the deployed site's (re-checked every minute by ETag) |
| `API_CORS_ORIGINS` | none | Browser origins allowed to call it, or `*` |
| `API_RATE_LIMIT` | `120` | Data requests per client per minute |
| `API_RANK_TIMEOUT_MS` | `5000` | Ranking deadline: a ranking that runs longer is stopped and answered 504 |
| `API_RANK_WORKER` | `1` | `0` ranks in-process, where the deadline is **not** enforced |

Rankings run in a worker thread, so the server keeps answering (health, criteria,
places, docs) while one runs, and one that overruns the deadline is really stopped: the
worker is terminated and restarted, and the request gets a 504 (a problem over REST,
JSON-RPC -32001 over MCP). Rankings run one at a time; one that cannot start within twice
the deadline gets a 503 with `Retry-After`. Details: "Ranking deadline" in
[RECOMMENDATIONS_API.md](RECOMMENDATIONS_API.md).

The API is for testing on this machine: it has no auth layer yet, so it answers only
requests addressed to localhost that come from this machine. `npm run dev` and
`npm run preview` listen on the network so a phone can open the site, but the API
inside them keeps that guard: another device gets 421 from `/api` (403 if it names
localhost in `Host`), and `API_CORS_ORIGINS` decides which browser origins may call
it there too.
Deploying it, or opening it to other teams, may need Mercari's internal External
Service Review first; it calls no outside service itself.

## Numeric and qualitative scoring parameters

| Parameter | Default weight | Logic |
|---|---|---|
| Rent (incl. 管理費) | 7 | ¥50,000 or less → 100; ¥200,000+ → 0 |
| **Value — rent/exclusive area** | **10** | **≤¥1,200/㎡/mo → 100; ≥¥2,800/㎡/mo → 0** |
| Move-in cost (初期費用) | 4 | **sunk** cost in months of rent: ≤2 → 100; ≥6 → 0 |
| Size | 5 | 70 ㎡+ → 100; 18 ㎡ or less → 0 |
| Year built | 3 | new → 100; 45 years old → 0 |
| Nearest private school | 8 | Nearest of Al Sanad School Japan (原町2-3-1) and Tokyo IQRA Int'l School (お花茶屋); doorstep → 100; 12 min → 0 |
| Nearest mosque / masjid / musalla | 8 | Nearest of Baitul Aman, Baitul Aqsa, Mizumoto Musalla, Yashio Masjid, Yashio Gujarati Masjid, etc.; doorstep → 100; 12 min → 0 |
| Nearest car auction | 0 | Nearest of USS Tokyo (野田市木間ケ瀬); off until given a weight; doorstep → 100; 120 min → 0 |
| Nearest shop | 0 | Nearest listed shop (Super19, 越谷市大間野町); off until given a weight; doorstep → 100; 20 min → 0 |
| Nearest station | 9 | doorstep → 100; 20 min walk → 0 |
| Nearest bus stop | 4 | doorstep → 100; 10 min walk → 0 |
| Nearest kindergarten | 6 | doorstep → 100; 15 min walk → 0 |
| Nearest elementary school (市立小学校) | 6 | doorstep → 100; 15 min walk → 0 |

The high-weight **Value · Rent/㎡** criterion divides monthly rent including
management fees by exclusive-use floor area. It highlights genuinely spacious,
good-value homes rather than merely cheap small apartments. Recurring extras
the ad lists outside rent (サポート費 …) are included, and parking too when
“Add parking to rent” is enabled, so the score is of the monthly total shown.

All anchors ("12 min = zero", "¥50k = perfect", …) and weights are adjustable
live in the UI; missing data simply removes that parameter's weight from the
average. A **Property features & lease terms** section exposes parking, bathroom,
comfort, kitchen, connectivity, security, storage, building and tenancy
features (e.g. free internet, city gas, pets, parcel box, fixed-term lease).
Each is bilingual, can prefer Yes/No, and defaults to weight 0 so existing scores
do not change until the user opts in. Unmapped portal details are still stored
under **Other source details**. The header's **⧉ Possible duplicates** panel lists
listings that look like one home but differ in a detail (a ¥2,000 rent gap, a
missing building name), so the automatic matcher kept them apart. Listings
that may all be one home are one case, shown side by side with the differing
facts marked; mark it **Same home** (shown as one listing from then on) or
**Different** with a click or the <kbd>S</kbd> / <kbd>D</kbd> keys, untick a
listing that does not belong, or mark every likely case the same at once.
`npm run dedup:eval` scores the automatic matcher against pairs the portals
themselves identify (SUUMO room codes, UR room numbers). A **保育園 toggle** optionally counts daycares
towards kindergarten. Settings persist in `localStorage`.

### Parking (駐車場)

In Saitama a car space is billed **separately from rent**, so it is tracked as
its own recurring cost. SUUMO's search pages omit it, so
optional `npm run detail:enrich -- --limit 10` selects relevant cross-source-unique
units, caches each detail page, and parses all useful details together, including the
駐車場 row (`敷地兽6600円`, `近隣143m9592円`, `敷地内無料`, `空無`, `-`).

In the current dataset (492 of 661 listings have parking data):

| | Count |
|---|---|
| Space available | **324** (222 on-site, 63 nearby) |
| — of which **free** | **39** |
| — of which paid | 285 — **¥1,100–19,800/mo, median ¥8,000** |
| No space available | 168 |

At the median that is **¥96,000 a year** on top of rent. Tick **"Add parking
to rent"** in the Weights panel and the rent criteria score
`rent + parking` instead — the honest comparison if you keep a car. An ad
that gives no parking price is not read as free: it is scored at
**Parking if unstated** (¥8,800/month unless you change it), so saying less
never ranks a home higher, while the monthly total shown leaves the unknown
charge out and marks it. A charge printed above the rent itself is treated as
a misprint and scored the same way. The Filters panel adds **any / must have /
free only** plus a max ¥/month cap. A space with no stated price does not
pass *free only*; a home that says nothing about parking at all is still never
dropped by these filters.

The effect is real: コート　ボヌール charges **¥21,000/month** (¥252,000/yr)
for parking and falls ~78 places in the ranking once it is counted.

### Move-in costs — and what you never get back

Japanese move-in money is not one number, because only part of it is ever
refunded. The scorer therefore penalises **sunk cost**, not headline cash:

| Component | Returned? | Treatment |
|---|---|---|
| **敷金 deposit** | **Partly** — refunded at move-out minus 原状回復 (restoration) | Only the assumed loss (default **30%**) counts as sunk |
| **礼金 key money** | **Never** — a gift to the landlord | 100% sunk |
| **清掃費 cleaning fee** | **Never** — charged upfront or deducted from the 敷金 | 100% sunk |
| 仲介手数料 agency fee | Never (≈1.1 months incl. tax) | 100% sunk |
| 保証会社 guarantor fee | Never (≈0.5 months) | 100% sunk |
| 火災保険 fire insurance | Never (≈¥20,000) | 100% sunk |
| First month’s rent | — | Counted in the upfront total, **excluded** from sunk cost (it buys a month of housing) |

This is what makes the comparison honest: **a ¥200k deposit is far cheaper
than ¥100k of key money**, even though the deposit is the bigger cheque.

Real figures are scraped from SUUMO (`敷金`/`礼金` columns) — in the current
dataset **60% of listings are 礼金ゼロ and 145 are ゼロゼロ物件** (neither
deposit nor key money). Anything the ad omits is estimated from the
assumptions above and clearly marked `est.` in the UI. Cleaning fees are
rarely printed, so they default to ¥1,200/㎡ (min ¥30,000).

Sunk cost is normalised **in months of rent** so cheap and expensive flats
compare fairly, and every assumption (deposit loss %, cleaning ¥/㎡, agency
months) is adjustable live in the Weights panel. Expanding a table row shows
the full breakdown: what you pay, what is gone, and what you should get back.

A real example from the data — two houses at **identical ¥149,000 rent**:

| | Sunk cost | 礼金 | Move-in score |
|---|---|---|---|
| 草加市西町戸建 | ¥352,048 | ¥0 | **90** |
| 八幡町戸建て | ¥678,184 | ¥144,000 | **35** |

### Choosing which places count

Every listing is measured against **every** reference place (536 listings ×
1,182 places ≈ 634k distances) in the browser at load time — about 90 ms to
build the index, then **2–3 ms** to re-score everything when a choice changes.

That means the **Places** panel is pure selection, never a pipeline re-run:

- **Nearest private school** — automatically uses the nearest private school from the catalog (Al Sanad, Tokyo IQRA); optionally restrict it to a subset.
- **Nearest mosque** — automatically uses the nearest mosque, masjid or musalla from the catalog; optionally restrict it to a trusted subset.
- **Nearest car auction** — the nearest car auction venue (USS Tokyo); scored only once you give it a weight.
- **Nearest shop** — the nearest listed shop (Super19 in Koshigaya); scored only once you give it a weight.
- **Station** — "nearest of all", or restrict it to the stations you would
  really commute from (e.g. only 獨協大学前〈草加松原〉).
- **Elementary school / childcare / bus stop** — same: keep all, or hand-pick
  a shortlist (e.g. only the 42 幼稚園, excluding 保育園).

Selections persist in `localStorage`. When you narrow the station set, the
scorer stops trusting the advertised 徒歩分 if the ad refers to a *different*
station than the one being measured, and falls back to the coordinate
estimate — otherwise the score would describe the wrong walk.

### Travel mode: walk vs bicycle

A **🚶 Walk / 🚲 Bicycle** toggle at the top of the Weights panel decides how
distances become minutes (80 m/min vs 250 m/min, both × the detour factor).
This matters enormously here: on foot, 98% of listings score **zero** on both
POI criteria, so the two heaviest-weighted parameters decide nothing. By
bicycle — how most Soka families actually do the school and mosque run — the
POIs become the deciding factor and the ranking changes completely:

| | Top result on foot | Top result by bicycle |
|---|---|---|
| Listing | 島根テラス (北越谷) | グリーンパークIII (新田) |
| Al Sanad | 102 min | **4 min** |
| Masjid | 69 min | **7 min** |
| Score | 53.3 | 72.2 |

The advertised station 徒歩分 is rescaled to the selected mode so every
parameter stays comparable.

### Criteria that decide nothing

A weighted criterion whose score is identical for nearly every listing
consumes weight without separating anything — it silently inflates the other
parameters. The Weights panel detects this over the **currently filtered** set
and shows:

- a ⚠ badge on the offending parameter, with the share of listings stuck at
  0 (or 100),
- a **Fit anchors to data** button that moves each flagged anchor to the 75th
  percentile of the observed values, so the criterion starts discriminating.

### Filters

The **Filters** panel narrows the listing set before scoring/ranking:

- **Area (町名)** — the headline filter: pick neighbourhoods and switch between
  **include** (keep only those areas) and **exclude** (drop those areas). Areas
  are derived from each address's 町名 (prefecture/city and block numbers
  stripped); there are 86 across the two cities.
- **City** — Soka / Koshigaya chips.
- **Rent** and **Size** — min/max bounds.
- **Rooms** — layout-family chips (2+, 3+, …).
- **Min score** — a 0–100 slider gating on the current weighted score.
- **Reach (max minutes)** — hide homes further than this from the nearest
  counted private school, mosque, elementary school and/or kindergarten, in the
  travel mode set with the weights (walk or bicycle). Schools and kindergartens
  are complete for Koshigaya and Soka only, so those two caps also drop homes
  in cities whose schools are not collected. A weight only nudges the score, so a cheap, large home an
  hour away can still rank first; a cap removes it. Applied after scoring, like
  the minimum score; a home with no measured distance is kept. In the API:
  `filters.poi1MaxMinutes`, `filters.poi2MaxMinutes`, `filters.schoolMaxMinutes`,
  `filters.kindergartenMaxMinutes`.

Filters persist in `localStorage`; the map, table, count line and CSV/Markdown
exports all reflect the filtered set live.

### Map ↔ table linking

The map draws the areas you choose, by default the search area (Soka,
Koshigaya, Kawaguchi, Yashio and Adachi): their municipal outlines (dashed),
prefecture borders (solid), Soka emphasised, their rail stations, and every
listing as a score-coloured dot. **⚙ Areas** (bottom-left) opens the area
picker: a small overview map of Kanto where clicking a municipality shows or
hides it, a checkbox list by prefecture (a prefecture's box takes all its
cities), search, *Search area* / *All* / *None*, and an **EN / 日本語** switch
for city, prefecture and scored-station names, and for the schools, kindergartens
and shops of Koshigaya and Soka (the region's other stations, and schools and
childcare outside those two cities, are named in Japanese only). The choice is remembered in the browser. Names appear
as you zoom in and never overlap. Only the 20 scored stations around the search
area count for the station score; the others are map context. **Hovering a dot
highlights the matching table row; clicking a dot pins it and scrolls that row
into view; hovering a table row highlights its dot on the map.** Hovering also shows a
preview card with the home's photo, rent, layout and score. Scroll to zoom, drag
to pan, use +/− to zoom, ◎ to fit the listings currently shown, and ⤢ to show
all the chosen areas.
The chips at the top toggle stations, schools, kindergartens, mosques, car auctions, shops and the green "new"
rings. Those places are pictogram badges (a schoolhouse, a tulip, a dome, a car,
a cart) on rounded squares, so they never read as a home, which is a round dot;
schools and kindergartens are small dots until the map is zoomed in far enough
for badges, and are named once zoomed in to a neighbourhood. A school with a
Japanese-language class or a resource room (通級) carries a small tag beside its
name. Hovering a badge shows the place's card (kind, address, and for a school
its support classes); clicking pins the card with links to its website and
Google Maps. Pinning a home joins it with dashed lines to the school,
kindergarten, shop and mosque its score measured to, each named with the travel
time. The legend holds the score scale and a distance scale bar. The map keeps
true proportions (longitude is scaled by cos latitude).

### Photos

Listings show a thumbnail in the table, a gallery (exterior 外観, photo 写真,
floor plan 間取り) in the expanded row, and a photo in the map's hover and
pinned cards. Only image URLs are kept; the pictures stay on the portals and the
browser loads them when shown.

- **SUUMO:** nothing is stored. SUUMO builds its image paths from the `bc=`
  property code already in every ad URL, so `src/domain/listingPhotos.ts`
  derives them.
- **AtHome, Nifty, RoomSpot:** their ad URLs carry no image path, so each
  collector keeps the picture URLs its result page showed in `listing.photos`
  (at most four, cleaned by `src/collectors/shared/photos.ts`: spinners and
  "no image" art dropped, athome thumbnails asked for at gallery size).
  Captures made before this existed have no pictures, so these listings gain
  photos as they are refreshed. A refresh whose page shows none keeps the
  earlier ones, and cross-listed rooms keep every portal's pictures.

Photos a portal does not have (a load error or a ≤100×100 "no image"
placeholder) are skipped in favour of the next picture, then a house icon.

Walking minutes are estimated as `straight-line distance × 1.3 detour ÷ 80 m/min`
(the 徒歩分 convention). For stations, the agent-listed 徒歩分 from SUUMO is
preferred when available, since it reflects the real route.

## Data

Persisted data lives in `data/` (`DATA_DIR` in `src/node/dataPaths.ts` is the only
place that knows). The web app never imports it: `npm run data:web` publishes
the two files the browser fetches into `public/data/` (below).

| File | Contents | Source |
|---|---|---|
| `reference/v1/` | Managed reference catalog: versioned cities, boundaries, and places (private schools, mosques, stations, schools, childcare, bus stops), originally from OpenStreetMap and curated map pins; Kanto municipalities, boundaries and rail stations (`railStation`, map only) from MLIT 国土数値情報 N03/N02 | Revisioned updates through `JsonReferenceDataRepository`; `npm run data:reference:app-ids` after adding places; `npm run data:reference:ksj -- --n03 <dir> --n02 <N02-xx_Station.geojson> --names <総務省 code.xlsx>` to import a new N03/N02 edition with English names; `npm run data:reference:masjids` to add the saved Google Maps masjid list (`reference/imports/`) to the scored mosques |
| `sources/suumo.json` | SUUMO family rentals (2K+) | `npm run scrape` |
| `sources/athome.json` | AtHome family rentals (2K+), including move-in money and amenity flags | `npm run scrape:athome` |
| `sources/roomspot.json` | RoomSpot/POLUS family rentals (2K+), including exact addresses and move-in money | `npm run scrape:roomspot` |
| `sources/ur.json` | UR賃貸住宅 vacant family rooms (2K+) from UR's own site, keyed on UR's estate and room codes | `npm run scrape:ur` |
| `ur-history.json` | Every UR room seen open, for the UR rooms page: our own UR sweeps, and ラク賃不動産's listing periods per room since 2026-05-29 (additive) | `npm run scrape:ur` (each sweep), `npm run scrape:ur-history` |
| `sources/nifty.json` | Nifty list-page rentals + cached historical detail enrichment | `npm run crawl:nifty` / `npm run import:nifty` |
| `sources/yahoo.json` | User-selected Yahoo! Real Estate detail listings, retained across rebuilds | Native-browser detail extraction; no automatic market crawl |
| `listings_raw.json` | Cross-source merged/deduplicated listings | `npm run data:build` |
| `listings.json` | Full archival data, geocoded + enriched with baked nearest places | `npm run enrich` |
| `availability.json` | Every ad-page check (listed / gone), newest per ad plus its full `history` | `npm run check:availability`; the `availability` stage of `npm run refresh` (`-- --watch`: the top-scoring homes most overdue for a check) |
| `properties/<id>.json` | One additive document per property, stored as one line of packed JSON (`npm run data:properties:show -- <id>` prints it in full): every value each portal reported (conflicts kept side by side, plus the value shown), every sighting, every check and lifecycle event, and a derived summary (first seen and where, last seen, off-market window, days on market, portal posting dates) | `npm run data:properties` (run by `data:build`, `check:availability`, `data:journal:compact`); `npm run data:properties:backfill` replays git history and backups; `npm run data:properties:repack` rewrites every file packed and checks none changed |

Property documents are the analysis record: they only ever grow. A value that
changes (rent, fees, address spelling) is added beside the earlier one with
the portal and the capture times that reported it; `chosen` is the latest one
and is what a view should show. Events (`ad.checked`, `lifecycle.status`,
`ad.superseded`, `property.merged`) are appended once and never edited, so a
re-listing never erases the earlier sold or gone time. See
`src/domain/propertyDocument.ts` for the schema; readers must ignore fields
they do not know.

The catalog pins the id the app shows for each place (`attributes.appPlaceId`), so saved
place selections survive added and retired places. The original per-category JSON
files it was migrated from were retired after M5 (see `DATA_ARCHITECTURE.md`).

Published for the browser (`public/data/`, served by Vite and copied into `dist/`):

| File | Contents | Source |
|---|---|---|
| `listings.json` | Compact browser payload (redundant proximities/audit text removed) | `npm run data:web` |
| `reference.json` | Snapshot of the managed reference catalog | `npm run data:web` |

The app loads both at startup, with loading, error/retry, and stale-copy states.

### User-selected Yahoo! Real Estate listings

`data/sources/yahoo.json` stores individually requested Yahoo listings as
an independent source, so ordinary refreshes cannot erase them. Public detail
captures are retained in `data/.captures/yahoo/`; email/tracking parameters
are removed from the saved listing URLs. These are partial observations, not a
complete Yahoo market snapshot or an automated Yahoo collector.

The first import is **グランコート草加**, 1st floor, 3LDK, 70.72㎡, ¥85,000/month
including management, with optional ¥11,000/month parking. It matches the
existing Nifty and SUUMO first-floor listings, so the dashboard retains one
property row with all three source links. The separate third-floor unit remains
separate; unknown-floor adverts cannot bridge conflicting known floors. The
advertised 草加 station connection is bus 15 minutes plus a 6-minute walk from
the bus stop—not a 6-minute walk from the station. Unknown cleaning fees and
lease type remain unknown; alternative guarantor fees are kept verbatim.

### Refreshing listings

```bash
# Inspect the request budget without any writes or network.
npm run refresh -- --plan

# Human CLI: bounded source discovery, then one derived-data rebuild.
# Up to 10 detail pages per portal (--detail-limit N; 0 turns them off), then a
# re-check of the top-scoring homes most overdue for one, within 60 ad-page
# loads (--availability-limit N; 0 turns it off; see collectors.config.json).
npm run refresh
npm run find:new -- --min-score 45 --max-rent 150000 --min-size 40

# Less frequent wider discovery (more pages, still preserves unseen history).
npm run refresh -- --deep

# Add --verbose only when diagnosing a collector; normal refresh output is a
# small per-source summary to avoid wasting terminal/model tokens.
npm run refresh -- --verbose

# Inspect durable run history and resume the first unfinished stage. The
# aliases below are equivalent to `npm run refresh -- --resume`.
npm run refresh:status
npm run refresh:resume

# Exclude RoomSpot collection for this run (and its later resumes).
# Existing RoomSpot source data is preserved in the merged dashboard.
npm run refresh -- --skip-roomspot

# Agent/native-browser workflow: prepare a checkpoint without starting collectors.
# Add --skip-roomspot here too when that portal should not be collected.
npm run refresh -- --prepare
# Use native browser tools to capture public list cards, then:
npm run capture:import -- --file <capture.json>
npm run refresh -- --resume --local-only

# Wider discovery is non-destructive. --full is currently rejected because
# configured page caps cannot prove complete per-city market coverage.
```

`npm run scrape` (SUUMO), `npm run scrape:athome` (AtHome), and
`npm run scrape:roomspot` (RoomSpot/POLUS) are incremental by default: they ask
for **newest-first** results, merge them into their source snapshots, and never
remove unseen old records (a partial crawl cannot prove a listing is sold).
`npm run scrape:all` runs all three. They use source IDs plus
normalized property/market identities to absorb rent changes, duplicate agency
adverts and cross-portal overlap gracefully. `--deep` scans every configured
newest-first page without early stopping; `--max-pages N` bounds a diagnostic
run. `--full` is currently rejected until collectors can positively verify per-city
exhaustion; page limits never authorize SOLD reconciliation. See REFRESH.md.

`npm run scrape:ur` collects UR賃貸住宅 (UR都市機構). It loads one UR city page
in the headed browser and calls UR's own API from inside it (`src/collectors/ur/`,
mapped in `research/ur-sites/ur-net-official.md`): every estate (団地) of the
target cities and every room UR advertises, about 20 calls in all. UR's city list
is its whole estate set, so every estate, vacant or not, becomes a `urDanchi`
reference place and is always drawn on the map; its 2-room-and-larger vacancies
join the `ur` source with UR's terms (敷金 2 months, no 礼金, 仲介手数料, 更新料 or
guarantor). A held room UR no longer lists is asked about once: UR answering
"no such room" is recorded in `data/availability.json` as gone. Estate
coordinates go into the geocode cache. `--dry-run` sweeps and prints only;
`--city Soka` limits the sweep. The refresh runs it as the `ur` stage.
Each sweep is also added to `data/ur-history.json` for the UR rooms page.

**UR rooms page (open and closed).** UR advertises only vacant rooms, so every
site lists open rooms only. The "UR rooms · open & closed" button (or `#ur-rooms`)
lists every UR room in the target cities seen open at any time, including the
ones let since, so a closed room can be ☆ watched and waited for: a watched room
that opens is listed first. A room's status is its newest evidence from either
source (`src/domain/urRooms.ts`); "closed" means it left UR's vacancy list, not a
confirmed contract. Watched rooms and the page's filters stay in the browser.
`npm run scrape:ur-history` fills in the history before our own sweeps began: it
loads each estate's page on ラク賃不動産 (www.ur-s.jp, mapped in
`research/ur-sites/ur-s-rakuchin.md`) in the headed browser, 8–14 s apart (about
8 minutes for the 44 estates), and adds its rooms and listing periods
(`--estate 50_4090` for one, `--dry-run` to print only). Run it now and then;
our own daily sweeps keep the page current in between. ラク賃 is a service the
project did not use before, so relying on it may need Mercari's internal
External Service Review. `npm run data:web` publishes the page's `ur-rooms.json`.

Rooms in one estate differ in size, so the page does not score them. Each estate
shows its English name beside UR's Japanese one (`src/domain/urEstateNames.ts`,
keyed by UR's estate code; a new estate is shown in Japanese until a name is added)
and how far its nearest mosque, private school, station, school, kindergarten and
bus stop are (`src/domain/urEstateNearby.ts`, baked into `ur-rooms.json` by
`npm run data:web`). Schools, kindergartens and bus stops are collected for the
target cities only, so one more than 3 km away is left out. The page can sort by
the nearest mosque and limit rooms to estates within a distance of one. The map's
estate card and the listing table show the English name too.

AtHome's public pages use browser verification, so its collector reads the
public search-result HTML in a headed Playwright browser and through the
site's own list endpoint. It opens **the AtHome homepage first**, waits for it to
load, then navigates the same tab to the requested search; it never cold-opens
that tab at a deep results URL. Navigation and capture requests are bounded,
with no automatic retries on a blocked/uncertain page. It captures
rent + management fee, layout, area, build year, deposit, key money, station
walk time, parking availability, pet/instant-move-in and other visible amenity
flags without crawling every detail page.

Incremental collectors continue newest-first until they cross the previous
observation boundary (two consecutive all-known pages). A generous emergency
ceiling prevents runaway pagination; `--max-pages N` is an explicit cap and can
miss new listings when set too low.

`npm run find:new` ranks only active listings first seen in the last 14 days.
Optional hard gates: `--min-score`, `--max-rent`, `--min-size`, `--parking
any|required|free`, `--bike`, and `-n`/`--limit`.

A full refresh reconciles against the previous build (tracked by
name+address+size, so a rent change is an update, not a new listing):

- **New listings** get `firstSeenAt` and are highlighted in the UI for **14
  days** — green `NEW` badge in the table, green halo on the map, and a
  **✦ new only** chip in the Filters panel.
- **Listings that vanish** from every source are **kept and marked `SOLD`**,
  never deleted: dimmed row + grey badge in the table, grey dot on the map.
  The Filters panel's **Status** chips (all / active only / sold only)
  control their visibility; `soldAt` records when they left the market.
  If a sold listing is re-advertised it becomes active again and keeps its
  original `firstSeenAt`.

Refresh and loading are kept cheap: `npm run refresh` orchestrates all sources
and emits only a compact summary; portal collectors stop after two all-known
pages when newest-first sorting is confirmed. Nifty now parses family units and
parking/amenity flags directly from list cards, so discovery needs no detail
requests. Browser captures are replayable locally; only summaries reach the model. Every invocation is checkpointed in
`data/refresh-runs.json` with start/completion times, durations, attempts,
per-stage status and discoveries, pre/post totals, net unique additions after
deduplication, duplicate counts, and lifecycle results. A process lock prevents
two refreshes from corrupting each other's checkpoints. If a portal fails its
last atomic source snapshot remains available, downstream data is rebuilt and
the command exits with status 2; `npm run refresh:resume` retries failed stages and their dependents, preserving successful independent
collectors even when they appear later in the pipeline. A mandatory build
stage failure stops immediately and is resumed the same way. `scrape.ts` carries parking data forward,
`enrich.ts` durably caches geocodes by normalized address (`--regeocode` to distrust), and `npm run data:web`
creates the compact dashboard payload with dictionary-encoded bilingual attributes. The browser recomputes distances from
coordinates, so baked nearest-place objects are not shipped twice. The table
renders 100 rows initially and loads more on demand; non-score filters run
before scoring. `npm run build` regenerates web data automatically.

`backfill:parking` is now a compatibility alias for `detail:enrich`. The optional
stage selects relevant deduplicated units (default rent <=¥150,000, size >=40㎡),
limits network requests with `--limit N`, and captures parking, lease, fees and
amenities together. `--replay` uses cached HTML with no requests; `--force`
rechecks within the budget. A persistent detail queue survives later scrapes.
The old `--all-missing` sweep is no longer supported.

`detail:athome` / `detail:roomspot` do the same for the agency store, which those
portals print only on detail pages: up to `--limit` (default 10) headed-browser page
loads, a persistent queue, per-ad backoff, a source circuit breaker on verification
or blocked pages, and `--replay` over cached captures. Only `agency` and
`agencyInfo` are accepted from these pages, and a stored store is never replaced.

The cities scraped and their page counts are configured at the top of
`scripts/scrape.ts` (`CITIES`).

Geocoding uses the free [GSI address search](https://msearch.gsi.go.jp/address-search/AddressSearch)
(no API key), which resolves to the 丁目/block level — good enough for walk-time
estimates, but treat exact positions as ±100–200 m.

## Project layout

```
src/
  web/                  ← React app (reads data; never imports Node, storage or collectors)
    data/                 · WebDataBoundary + runtime client that fetches public/data/
    components/           · PlacePanel, FilterPanel, WeightPanel, ListingTable, MapView, AddListingForm,
                            BriefingBar, ReviewMode, InquiryDraft, BackupPanel
    hooks/                · persisted config, filters, places, marks, custom listings
    userState/            · the only localStorage adapter (plus an in-memory one for tests); backup.ts exports and merges it, taking the decisions from domain/sharedState/
    lib/export.ts         · CSV/Markdown export
  domain/               ← pure, testable logic shared by every layer
    types.ts              · listing, place and score shapes
    scoringConfig.ts      · all weights & anchors (the single tuning point)
    scoring.ts            · the 0–100 engine
    geo.ts                · haversine, walk-time estimation
    referenceData.ts      · the reference model built from a loaded snapshot
    places.ts             · the flat catalog of every reference place
    proximityIndex.ts     · runtime listing × place distance matrix
    placeSelection.ts     · applies "which places count" to a listing
    diagnostics.ts        · finds criteria that decide nothing
    filters.ts            · area/city/rent/size/layout predicates
    marketRent.ts         · what similar homes ask: the "vs market" estimate
    briefing.ts           · what is new, a deal, taken or booked today
    reviewQueue.ts        · the one-at-a-time review session
    inquiry.ts            · the Japanese inquiry message
    sharedState/          · the decisions that travel between browsers: the registry of shared collections and their decoders
    recommend/            · ranking pipeline, criteria schema, request decoding, explanations
  collectors/           ← fetch, parse and submit observations (suumo/, athome/, roomspot/, nifty/, ur/, enrichment/, shared/)
  data-layer/           ← contracts, ingestion/correction/bootstrap services, per-source policies, lifecycle
  storage/json/         ← JSON-file implementation of the data-layer repositories
  refresh/              ← refresh plan and run ledger
  api/                  ← recommendations API over published data (read-only)
    service.ts            · transport-free handlers; snapshot.ts loads data (directory or URL)
    http/                 · HTTP handler, OpenAPI, Swagger UI      mcp/ · MCP tools
  node/                 ← locks, atomic writes, data root path
  integrations/         ← GSI geocoding client
data/                   ← the persisted datasets above
public/data/            ← published web assets (npm run data:web)
scripts/                ← CLI entry points only (npm run …)
  scrape.ts             ← incremental SUUMO collector
  scrape-athome.ts      ← headed-browser incremental AtHome collector
  scrape-roomspot.ts    ← headed-browser incremental RoomSpot/POLUS collector
  scrape-ur.ts          ← UR賃貸住宅 estates and vacancies through UR's own API, in the headed browser
  scrape-ur-history.ts  ← every UR room's past listing periods from ラク賃不動産, in the headed browser
  enrich.ts             ← cached batch geocode + enrich
  rank.ts               ← terminal top-N (`--bike` for cycling distances)
  serve-api.ts          ← recommendations API: REST, Swagger UI and MCP (`npm run api`)
tools/architecture/     ← test enforcing the layer rules in DATA_ARCHITECTURE.md
```

## Known caveats

- **POI zero-anchors are harsh.** Al Sanad School sits in far-north Soka and the
  masjid is across the border in Koshigaya (大間野町), so for most of the search
  area both POI scores are 0 (12-min anchor) and totals top out around 53. Raise
  the anchors in the UI if you want POI proximity to differentiate more gently.
- **The northern city (Koshigaya) has strong options.** 北越谷・新越谷-area
  listings often top the ranking on rent/size, and 新越谷/蒲生 listings are the
  closest of all to the masjid (a few are <20 min walk). School, kindergarten,
  bus and station reference data all cover both cities so the comparison is fair.
- **松原団地駅 no longer exists** — it was renamed **獨協大学前〈草加松原〉** in
  April 2017. Soka has four Tobu Skytree stations: 谷塚・草加・獨協大学前・新田.
- SUUMO cassettes only expose the 町名 (no banchi), so geocodes are block-level.
- One representative room per property is kept (the largest family-size room).
