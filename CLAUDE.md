# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Self-hosted portfolio tracker. Node 22 + Express + better-sqlite3 backend talking to a Vite-built React 18 SPA, both packaged as Docker containers and orchestrated via `docker-compose`. Designed to run on a Synology NAS but works anywhere Docker does.

Tests exist only for the portfolio metrics (`cd frontend && npm test`). There is **no linter, no TypeScript, no CI pipeline**. The repo is two large files (`backend/server.js` ~2,600 lines, `frontend/src/App.jsx` ~9,200 lines) plus Docker plumbing.

The `feat/portfolio-pal-ui` branch (i18n DE/EN, light/dark theming, ETF Screener) has been merged to `main`. Active development continues on `main` via tactical commits.

## Common commands

```bash
make start          # docker-compose up -d
make stop           # docker-compose down
make restart        # restart containers in place
make build          # docker-compose build --no-cache && up -d   (use after server.js / App.jsx changes)
make logs           # tail logs from both containers
make backup         # SQLite dump → backups/*.db.gz (also wired to cron)
make restore        # restore newest backup, recreates containers
make stats          # curl /api/stats for cache + uptime numbers
make deploy         # ./deploy.sh — roll out origin/main to the Strato VPS (config in git-ignored .env.deploy; --dry-run to preview)
```

NPM scripts inside each subproject (rarely run directly — Docker drives everything):

```bash
# backend/
npm run start       # node server.js
npm run dev         # nodemon (only useful outside Docker)
npm run health      # curl + pretty-print /api/health
npm run stats       # curl + pretty-print /api/stats

# frontend/
npm run dev         # vite dev server (port 5173) — only used for local debugging
npm run build       # vite build → dist/   (the Dockerfile does this internally)
npm test            # node --test: metrics.js (needs Node 22, no install)
```

### Iterating on code

- **Backend code change** → `make build` (or, faster when npm registry flakes during the Docker build: `docker cp backend/server.js portfolio-backend-v3:/app/server.js && docker restart portfolio-backend-v3`).
- **Frontend code change** → `docker compose build portfolio-frontend-v3 && docker compose up -d`. Vite is invoked inside the Dockerfile's builder stage; no local install needed unless you want `npm run dev`.
- **After deploy**, do a hard reload in the browser — the bundle filename is hashed (`index-XXXXX.js`) but cached resources around it sometimes need cache-bypass.

## Architecture

### Two-container layout

```
browser  ─►  :3002  nginx (frontend)  ─►  proxy /api/  ─►  :3001 express (backend)
                                                              │
                                                              ├─► SQLite at /app/data/portfolio.db
                                                              ├─► yahoo-finance2 ─► Yahoo Finance
                                                              ├─► Frankfurter API (FX rates)
                                                              └─► Alpha Vantage (optional fallback, AV_API_KEY)
```

Ports are overridable: `FRONTEND_PORT` (default 3002) and `BACKEND_PORT` (default 3003 → container's 3001). Inside the docker network nginx talks to `portfolio-backend-v3:3001` directly.

### Backend (`backend/server.js`)

Async route handlers are wrapped right after the DB setup: a rejection goes to the JSON error handler at the end of the file (HTTP 500) instead of ending the process.

Single-file Express app organised by big ASCII-banner sections — search for `// ════` to navigate. Major sections in order:

1. **Config / Logger / DB Setup** — env-var driven; SQLite is opened with `journal_mode = WAL` and foreign keys on
2. **Schema v3 + Migrations** — `db.exec(\`CREATE TABLE IF NOT EXISTS …\`)` runs every boot; columns/tables that were added later are also patched in with conditional `ALTER TABLE` blocks below
3. **Middleware** — helmet, compression, cors, express-rate-limit (`RATE_LIMIT_MAX_REQUESTS`), JSON parser
4. **USERS / PORTFOLIOS** routes — bcrypt PIN auth, soft-deletes via `deleted_at`. Login/register return a session `token` (row in `sessions`, 30-day TTL); the frontend keeps it in the module-level `_token` (never in localStorage) and `apiFetch` sends it as `Authorization: Bearer`. `getUserId(req)` resolves that token — it is the only identity source. Guards live right below it: `requireLogin` (sets `req.uid`), `requireSelf` (`:userId`/`:id` must be the caller — 403), and `requirePortfolio` / `requireTransaction` / `requirePlan` (`:id` must belong to the caller — 404, so foreign ids aren't confirmed). **Every new user-scoped route must use one of them**; `PUT /api/transactions/:id` additionally checks the target `portfolio_id` via `ownsPortfolio()`. `Analytics.jsx` uses raw `fetch` and sends `user.token` itself.
   **Stay signed in:** `POST /api/session` copies the token into the HttpOnly cookie `pp_session` (Path `/api/session`, SameSite=Strict, Secure on https); `GET /api/session` turns it back into a login after a reload. The cookie is valid for nothing else, so all other routes still need the Bearer header (no CSRF surface). Logout clears it.
   **Accounts:** registration is invite-only (`invites` table, 6-char codes; an empty DB lets the first account register without one — keep that bootstrap). Set passwords **only via `setPassword()`**: it re-hashes, clears an open reset link and deletes the user's other sessions (all of them after a reset). Reset tokens are stored only as SHA-256, links are built from `APP_BASE_URL` (never the Host header) with the token in the URL fragment; mail goes through `sendMail()` (nodemailer, SMTP from env; no `SMTP_HOST` = logged, not sent). Same concept as Budget-Pal's `feat/passwort-reset`. The login screen switches mode from the URL: `?invite=`, `/forgot-password`, `/reset-password#token=` and then clears it with `history.replaceState`.
   **Passkeys** (`/api/passkeys/*`, `@simplewebauthn/server` + `/browser` v13, tables `passkeys` and `webauthn_challenges`): same flow as Budget-Pal incl. its review fixes — the challenge is read from the response's `clientDataJSON` and consumed (never "newest open challenge"), `userVerification: required`, adding a passkey needs the current password and mails a notice, a password **reset** (not a change) deletes all passkeys, login/options and verify are rate-limited, device names capped at 60. `rpID`/origins come from `WEBAUTHN_RP_ID` / `WEBAUTHN_ORIGINS`, never the request — a wrong value makes the browser reject every ceremony with `SecurityError` (Budget-Pal shipped with `localhost` in production). Both login paths return `loginResponse(user)`. Synced Apple/Google passkeys keep `counter` at 0, so clone detection via the counter doesn't apply to them.
5. **TRANSACTIONS / Savings Plans** — BUY/SELL records, `price_usd` is denormalised at insert time using the FX rate of the trade date. `PUT /api/transactions/:id` accepts an optional `portfolio_id` field to move a transaction to a different portfolio atomically.
6. **SETTINGS** — per-user JSON KV; `PUT` merges: fields the request leaves out keep their value
7. **QUOTES** — Yahoo proxy + Alpha Vantage fallback + batch endpoint + intraday endpoint
8. **FX ROUTES** — Frankfurter API proxy
9. **ANALYTICS ENDPOINTS** — `history-multi`, `dividends-multi`, `history-multi-intraday` for the performance/correlation views
10. **Health/Stats** — `/api/health`, `/api/stats`

#### Yahoo proxy specifics (read this before touching `fetchYahoo`)

Yahoo's `/v8/finance/chart` API now requires crumb+cookie+session auth. The naive "rotate User-Agent and pray" approach fails ~60–100% of the time. The code uses **`yahoo-finance2` v3** (note: v2 is deprecated and returns HTML auth walls).

Key conventions:

- Use the **constructor pattern**: `const yahooFinance = new YahooFinance()`. v3 throws if you call methods on the default export.
- `fetchYahoo(symbol, range, interval, events?)` is the entry point. It calls `yahooFinance.chart()` and then `ynt2RawChart()` to **convert back to Yahoo's raw `{ chart: { result: [...] } }` shape** because the rest of the server and frontend expect that shape. Don't change the shape — change `ynt2RawChart()` instead.
- `rangeToPeriod1()` translates Yahoo's "2y"/"1mo"/"ytd"/"max" range strings into the `Date` objects v3 needs.
- Pass `{ validateResult: false }` as the module-options arg to tolerate Yahoo schema drift.
- The backend runs on `node:22-alpine` (needed by `@simplewebauthn/server` ≥ 10 and `better-sqlite3` 13). yahoo-finance2 v3 is marked deprecated in favour of v4 (Node 22+) — a possible follow-up, v3 still works. The Dockerfile installs `python3 make g++` only for `npm install` (native modules often have no prebuilt musl/arm64 binary) and removes them in the same layer.

Errors are normalised back to three user-visible messages: `"Yahoo Finance rate limit — try again in a minute"`, `"Symbol "X" not found on Yahoo Finance"`, `"Yahoo Finance request timed out"`. Anything else surfaces raw.

#### Caching layers

- `quotes_cache` — raw Yahoo JSON blobs, TTL via `QUOTE_TTL_MIN` (default 5 min for daily, 15 min for intraday). Cache key: `symbol` for default 2y range, `symbol_r{range}` for other ranges, `symbol_{interval}` for intraday.
- `parsed_quotes` — compact per-symbol row used by the batch endpoint
- `fx_cache` — FX rates, TTL `FX_TTL_MIN` (default 60 min)
- `etf_holdings_cache` — ETF holdings JSON, 24h TTL
- `etf_quote_summary_cache` — compact `{price, changePct, currency}` per symbol; smart TTL (60 min market hours, 24h off-hours). Written by both the summary batch endpoint and the raw quote endpoint.
- `etf_search_cache` — ETF search results keyed by normalised query, 60 min TTL
- `dedupFetch(key, fn)` — in-flight request coalescing so a burst of concurrent calls for the same symbol only triggers one upstream fetch

`POST /api/etf/quotes/summary` — batch endpoint replacing per-symbol quote fetching in the ETF Screener. Reads from `etf_quote_summary_cache` → `quotes_cache` → Yahoo (three-level hierarchy). `extractSummaryFromRaw(raw)` on the backend mirrors the frontend's `extractQuoteFromRaw`.

#### AI / PDF import

`POST /api/tools/parse-pdf` extracts text with `pdf-parse`, sends it to the user's configured AI model (`settings.api_keys.ai = { provider, endpoint, model, key }`), and falls back to `tryComdirectRegex()` if no AI is configured or the call fails. All provider calls go through the adapter `aiBase()` / `aiHeaders()` / `aiListModels()` / `aiChat()`:

- Settings shape: `api_keys.ai = { provider, endpoint, model, key, profiles: { [providerId]: { endpoint, model, key, ok } } }`. The top-level fields are the active config (the only part the backend reads); `profiles` remembers every provider's config so switching providers in `SettingsModal` restores its key/model, and `ok` (last connection test succeeded) drives the ✓ / 🔑 tags in the provider dropdown. Built by the `aiSettings` memo in `App`; old settings without `profiles` are seeded from the active config on login.
- Settings backup: the Import/Export modal's "Settings" tab downloads `{ format: "portfolio-pal-settings", version: 1, settings }` (the saved `GET /api/users/:id/settings` payload, including every API key in plain text) and restores it via `PUT` + `applySettings()` — the same hydration function login uses.
- The provider list (id, label, default endpoint, API-key console URL, optional warning note) lives in `AI_PROVIDERS` in `App.jsx`. Adding an OpenAI-compatible provider needs only a new entry there.
- **Anthropic** uses the native Messages API (`x-api-key` + `anthropic-version`); every other provider uses OpenAI-compatible `/chat/completions` + `/models`.
- `aiBase()` appends `/v1` only to a bare host (LM Studio/Ollama); endpoints with a path are used as-is (Z.AI `/api/paas/v4`, Gemini `/v1beta/openai`, Kimi Code `/coding/v1`). Inside Docker it rewrites `localhost` → `host.docker.internal` (the compose file adds `extra_hosts` for Linux/Synology).
- Kimi has two separate products: Kimi Platform (`moonshot`, pay-as-you-go) and Kimi Code (`kimi-code`, coding subscription — Kimi restricts it to coding tools; never spoof the User-Agent). Z.AI has a global (`zai`) and a China-mainland (`zai-cn`, bigmodel.cn) entry with different key consoles.
- Local providers get `reasoning_effort: 'none'` + `/no_think` — otherwise reasoning models (Qwen3) spend the whole token budget thinking and return empty content. Cloud requests omit `temperature`; OpenAI gets `max_completion_tokens` instead of `max_tokens`.
- `POST /api/tools/test-ai` returns the model list (drives the model `<select>` in `SettingsModal`) and, if a model is set, pings it.
- nginx gives `/api/tools/` a 180 s read timeout (the rest of `/api/` is 30 s) because local models can be slow.

When debugging "stale data" issues, first check `/api/stats` for `cacheHits`/`cacheMisses`, then look at `updated_at` in the relevant `*_cache` table.

### Frontend (`frontend/src/App.jsx`)

Single-file React 18 app, ~9,200 lines. Navigation:

- Search for `// ════` banners — top-level components (`LoginScreen`, `Rail`, `EtfRail`, `EtfExplorer`, `TreeMapView`, `BarChartView`, `Tooltip`, `PerformanceView`, etc.)
- The router-equivalent is `activeTab`, the key of a view in `AREAS`: four areas (Übersicht, Positionen, Analyse, Planen) with up to four views each. Search `activeTab === "X"` to find a view's render. A new view goes into `AREAS` (key, `path`, label), not into a new tab; `PERIOD_VIEWS` lists the ones with period toolbar and summary bar
- Every view has an address (`#/analysis/dividends`, detail page `?symbol=NVDA`, ETF Screener `#/etf`). An effect in `App` writes it from the state, `popstate` reads it back; change the state, never `location`
- Start page: `frontend/src/Overview.jsx` holds the grid (react-grid-layout, 12 columns), the views and the data; `frontend/src/overviewWidgets.jsx` holds the widgets. A new widget is one component `({ c, o })` plus one line in `WIDGETS` (default size, options) and the texts `widgets.w_<id>` (name), `d_<id>` (what it shows), `o_<option>`, `c_<choice>`; the settings menu is built from that line. `c` is the shared context built in `Overview`, `o` the widget's options
- Overview views (layout, options per widget, period) are saved per user under `/api/users/:id/overview-views`, with a copy in `localStorage` (`pp-overview-<id>`). `cleanView` drops unknown widgets and options, so removing one needs no migration. Below 900 px the grid is packed into 6 or 1 columns and cannot be edited; that arrangement is never saved
- `POST /api/instruments/summary { symbols }` gives the overview sector, country, dates, news, targets and fund contents for many symbols from the existing caches. It answers after 15 s at the latest and lists the rest in `pending`; the client asks again
- Its hints ("Das braucht deine Aufmerksamkeit") come from `checkData` and `findAttention` in `metrics.js`, which also holds the default limits (20 % single share, 5 points off target, dividends 45 days ahead). Sector, currency, region and overlap weights are in `composition.js`
- Colours on the overview: `--fg-1` = portfolio value, `--money` = own money (buys, sells), green/red only for the result of prices
- Command palette (⌘K / Ctrl+K): `frontend/src/CommandPalette.jsx`; its entries are built in `App` (views come from `AREAS`, so a new view shows up by itself)
- When `etfMode === true` (set at App root), the entire view switches to `EtfExplorer` instead of the portfolio views
- Global state lives in the top-level `App` function; props are drilled (no Redux/Zustand/Context)

#### Portfolio metrics (`frontend/src/metrics.js`)

**The only place that computes quantity, cost basis, realised/unrealised gain, period return and volatility.** Header, holdings table, performance chart, detail page and Monte Carlo call it; never add up transactions in a component. Pure functions, covered by `frontend/test/metrics.test.mjs`; run `npm test` after every change.

- Average-cost method per portfolio **and** symbol (`buildLedger`). A sell without enough shares closes only what is there; the rest is `uncoveredQty` and shows up in the "Daten prüfen" line (`checkData`).
- Period return is time-weighted (`computeSeries` / `periodSummary`): deposits and withdrawals are no performance. All past prices use today's FX rate, so currency moves are not in it; dividends are not either.
- No quote or no FX rate → the position is carried at cost. Never fall back to a rate of 1.
- History is requested via `PERIOD_HISTORY_RANGE`, longer than the period, so the first day has a price for every position.

#### i18n

`react-i18next` with `i18next-browser-languagedetector`. Translation files at `frontend/src/i18n/{en,de}/common.json`. Initialised in `frontend/src/i18n/index.js`. Language preference stored in `localStorage` key `pp-lang` **and** server-side in the `settings` table JSON blob as `ui_language`.

Usage: `const { t } = useTranslation(); t("section.key")`. All user-visible strings must go through `t()`.

#### Theming

CSS custom properties on `:root` / `[data-theme="dark"]` / `[data-theme="light"]`, injected by `useGlobalStyles()`. Theme toggled by setting `document.body.setAttribute("data-theme", ...)` and stored in `localStorage` key `pp-theme`. The `THEME` object holds only `var(--*)` references — changing the `data-theme` attribute is the only required action to switch themes.

Both themes use the Pal palette (dark stays the default); green/red/yellow keep their own light/dark values. Fonts (Fira Sans, Fira Code, Instrument Serif) are self-hosted from `frontend/public/fonts` — no Google Fonts request.

#### CSS design system — official UI patterns

The UI follows the **Pal design system** (source: Trade-Pal; Figma file "Fintools", page "Design System", variables carry these CSS names as code syntax). Migration plan and status: `docs/design-migration-inventur.md`. Rules: no radius on surfaces (max 2px), radius 12 + `--shadow-modal` only for overlays (popover, user popup, dialog, tooltip); tiles meet edge to edge with 1px hairlines instead of card shadows; **active state = `--fg-1`** (fill or line), blue `--accent` only for selection, links and focus; green/red only for gain/loss; numbers in `--font-mono`.

Classes defined in `useGlobalStyles()` must be used consistently across the entire app:

- **`rail-density-row` + `rail-density-btn[.active]`** — Segmented control for 2–4 equal-width toggle options (e.g. Export/Import, Portfolio/ETF switcher, Compact/Relaxed, DE/EN, Light/Dark). Segments overlap by -1px; active = filled `--fg-1`. Do **not** use custom inline styles for new toggles.
- **`app-nav-tab[.active]`** — Navigation tab for horizontal tab bars (top nav bar, ETF inner nav). Transparent background; active = `--fg-1` text plus 2px underline.
- **`rail-btn[.active]`** — Rail entry; active = `--surface-2` plus a 2px `--fg-1` bar on the left (`inset` box-shadow).
- **`btn[.primary|.danger]`** inside **`btn-row`** — Buttons without radius; primary = filled `--fg-1`.
- **`overlay-card`** — Surface for every overlay (tooltip bubble, user popup); **`menu-row[.danger]`** — rows inside it.
- **`rail-hint`** — One-line inverted hint next to the collapsed rail (`SidebarTip`, `RailBtn`).
- **`label`** (9px caps micro label), **`num`** (mono, tabular figures), **`avatar`**.
- **`Modal`** (`title`, `onClose`, `width`, `footer`, `zIndex`) is the only dialog shell: `dialog-backdrop` (`--overlay`, no blur) + `overlay-card dialog` with `dialog-head` (lowercase thin title, close icon), `dialog-body`, optional `dialog-foot`. Confirmations (`DeleteConfirmOverlay`, `DeleteEtfModal`) use it too; don't build new backdrops.
- **`FLabel` / `FInput` / `FSelect`** render `field-label` / `field` (radius 2, focus border `--fg-1`).

#### Icons

All icons come from **Iconoir** (`iconoir-react`) through `frontend/src/icons.jsx`, which re-exports them under the names the code already uses and accepts `size` / `color` / `strokeWidth` (default 1.5). Import icons only from `./icons.jsx`; to add one, add a line there. Do not reintroduce `lucide-react` or mix icon sets.

Key CSS custom properties for table row backgrounds (always opaque — required so sticky/pinned cells don't bleed through during horizontal scroll):

- `--row-accent-bg` — blue-tinted row background used for hovered rows and sub-rows (expanded transaction groups). Opaque: `#131928` dark / `#edf2fe` light.
- `--surface-2` — alternating odd-row background.

Pinned `<td>` cells use `background: inherit` (not a hardcoded colour) so they always track their `<tr>` background including JavaScript-driven hover changes.

#### Tooltip system

All portal-rendered tooltips go through `_tipBubble(pos, width, title, body, side)`:

- **Viewport clamping**: `left` is clamped to `[width/2 + 8, innerWidth - width/2 - 8]` to prevent overflow on left/right edges.
- **`side` prop**: `"top"` or `"bottom"` forces placement. Omitting auto-detects: prefers above unless within `~80px + EST_H` of the top, then flips below; also flips above if below would overflow the bottom edge.
- `InfoTip` and `LabelTip` both accept and forward `side`.
- `SidebarTip` and `RailBtn` tooltips render via `createPortal(…, document.body)` so that CSS `transform` on a rail container cannot create a containing block for `position: fixed`.

#### ETF Screener

`EtfExplorer` → `EtfRail` + `EtfHoldingsTable`. Lives entirely in `App.jsx`. Theme, language, density and currency live in `SettingsModal` (rendered once from the App root for both modes), not in the rails; only `EtfRail` keeps its own currency list. `UserModal` is reused in `EtfRail` with `subtitle="ETF Screener"` and a `switchLabel` override.

#### Two in-memory caches at module scope

- `_chartMem` — raw Yahoo chart JSON keyed by `SYM` for daily data, `SYM_1d` for intraday. Survives across remounts but not page reload. Used by the tooltip sparkline + holdings view.
- `_divMem` — dividend events per symbol

Both are wrapped behind `globalChartCache` and `globalDivCache` accessors, with `_chartPrefetch(sym)` / `_divPrefetch(symbols)` for batched warmup.

#### Instrument detail page (`frontend/src/InstrumentDetail.jsx`)

Clicking an instrument in the treemap, bar chart or holdings list (portfolio and ETF Screener) sets `detailSymbol`, which replaces the period toolbar, summary bar and content area with `InstrumentDetail`; switching a top tab, "Zurück" or Esc closes it. Layout follows Trade-Pal's detail view: Instrument Serif title, then panels on a `react-grid-layout` grid (v2 API, 12 cols, drag handle `.detail-drag`, `createScaledStrategy(1.18)` in comfort mode). Panels: price chart (buy/sell markers, Ø cost line), position, performance tiles, treemap and bar chart with the instrument highlighted (`renderTreemap` / `renderBars(sym, subView)` render-props from the caller, `highlight=` on `TreeMapView` / `BarChartView`; titled from `contextTitle`, e.g. "im SCHD"), transactions, monthly closes, dividends (upcoming + paid, received amount from holdings on each ex-date), short interest, key figures, analysts, profile, news.

Data: `GET /api/instrument/:symbol` (public, like the quote routes) bundles quoteSummary modules + 5y dividend events (cached 6 h as `inst_SYM` in `quotes_cache`) and Yahoo news (`news_SYM`, 30 min). Views (layouts) apply to all instruments: four presets in `PRESETS` (user edits stored under `presets` in the same blob, "Auf Standard zurücksetzen" deletes the edit) plus own views, stored in `user_kv` key `detail_views` via `GET/PUT /api/users/:id/detail-views` (requireSelf) and mirrored in `localStorage` `pp-detail-views` (the only store when logged out).

#### PerformanceView — the chart hot spot

This is where most of the chart-related work lives and where most of the bugs hide. Key contracts:

- The y-axis has three display modes (`yMode = "abs" | "rel" | "pct"`), controlled by a tristate toggle in the legend row. `displaySeries` is derived from `visibleSeries` and applies the chosen transformation.
- The 1D period is special-cased: it fetches `POST /api/quotes/history-multi-intraday` separately and renders minute-level data. The x-axis formatter checks for an ISO-datetime `T` to switch from date → `HH:MM`.
- Instrument series carry an `owned: true|false` flag per point. Owned segments render as solid lines; unowned segments (price history before the first buy or after a full sell) render as dashed ghost lines using `seriesPaths[i].ghostLine`. The path builder `_mkPath` is a top-level `useCallback` — **don't inline it inside the `displaySeries.map()` body** (see the esbuild TDZ note below).
- Per-instrument BUY/SELL markers are placed directly on the line at the correct y-coordinate, via the `instrTxMarkers` memo. They open `instrTxPopover` on hover.
- Series colour assignments propagate up via `onSeriesColorsChange` so the Vergleich-picker pills in the parent can render with the **exact same colour** as the line.

### esbuild TDZ trap (real footgun, learned the hard way)

Vite's production minifier (esbuild) preserves the original `const` ordering of the React component scope. If you write a `useEffect` or `useMemo` whose **dependency array references a `const` declared later in the same component**, the bundle will throw `ReferenceError: Cannot access 'X' before initialization` at runtime (in the minified bundle the variable looks like `Ke` / `qe`). The dev mode does not catch this — only the production build crashes.

Rule of thumb:

- Effects that depend on a memo/state must be declared **after** the thing they depend on.
- Helper functions used inside `displaySeries.map(s => …)` callbacks that capture `xS` / `yS` should be hoisted to top-level `useCallback`s, not defined inline in nested closures — nested closures over component-scope `const`s can also produce TDZ in the minified output.

If you ever see a `Cannot access 'X' before initialization` in the deployed bundle, the fix is structural (re-order declarations), not logical. Grep the unminified bundle around the reported offset to identify which symbol the minified name maps to — that's the fastest way to locate the offending file.

## Database

SQLite v3 schema in `data/portfolio.db` (gitignored). Schema is declared inline in `server.js` and re-applied on every boot via `CREATE TABLE IF NOT EXISTS`. New columns are added with conditional `ALTER TABLE` in the migrations block — follow that pattern when adding columns, do not write external migration files.

Key tables:

- `users`, `portfolios` (soft-deleted), `transactions` (with `price_usd` denormalised)
- `savings_plans` (recurring buys)
- `quotes_cache`, `parsed_quotes`, `fx_cache`, `av_usage` (rate-limit tracking for Alpha Vantage)
- `etf_holdings_cache`, `etf_quote_summary_cache`, `etf_search_cache` (ETF Screener caches — see Caching layers above)
- `user_kv` (per-user JSON KV), `user_etfs` (saved ETF screener picks), `settings` (display currency, API keys, **and `ui_language`**), `sessions` (login tokens)

`make backup` produces gzipped SQL dumps in `backups/`. `make restore` recreates the DB from the newest dump.

## Environment variables

Set in `docker-compose.yml` or via a real `.env` (git-ignored, as are `env.txt`, `backups/*` and settings-export JSON files — never commit keys; the repo is public):

| Var | Default | What it does |
|---|---|---|
| `BACKEND_PORT` | 3003 | Host port for backend |
| `FRONTEND_PORT` | 3002 | Host port for frontend nginx |
| `QUOTE_TTL_MIN` | 5 | Daily quote cache TTL |
| `FX_TTL_MIN` | 60 | FX rate cache TTL |
| `RATE_LIMIT_MAX_REQUESTS` | 200 | Express rate-limiter, per IP per 15 min |
| `LOG_LEVEL` | info | error / warn / info / debug |
| `AV_API_KEY` | (empty) | Optional Alpha Vantage key for fallback quotes |
| `TZ` | Europe/Zurich | Backend container timezone (requires `tzdata` package, installed in `backend/Dockerfile`) |
| `SMTP_HOST` … `SMTP_FROM`, `APP_BASE_URL` | empty / `http://localhost:3002` | Password-reset mail; values from the git-ignored `.env` (template `.env.example`) |
| `WEBAUTHN_RP_ID` / `WEBAUTHN_ORIGINS` | `localhost` / `http://localhost:3002` | Passkey domain binding; production `fintools.doebele12.de` / `https://fintools.doebele12.de` |

Backend timezone is set via `TZ` env var, not a host `/etc/localtime` bind mount — the host path is a macOS symlink into versioned tzdata (e.g. `/var/db/timezone/tz/2025c.1.0/...`) that breaks the container after macOS tzdata updates and blocks `docker compose up` entirely.

## Commit conventions

History uses Conventional Commits (`feat:` / `fix:` / `chore:` / `feat(performance):` / `fix(backend):`). Commit bodies are paragraph-style with a wrapped explanation of the *why*, sometimes followed by `Co-Authored-By: Claude …`. Match this style for new commits.

Commit directly to `main` for tactical fixes; for non-trivial feature work the convention has been one feature branch + PR (see PRs #1 and #2 for examples).

## Things that don't exist

So you don't go looking for them:

- No Jest/Vitest/Playwright config, no backend tests — besides `frontend/test/metrics.test.mjs` there is only `backend/scripts/passkey-ceremony-test.js`, a manual passkey check with a software authenticator (run it against a throwaway backend; usage in its header)
- No ESLint / Prettier config
- No TypeScript — both backend and frontend are plain JS
- No CI/CD (no `.github/workflows/`, no fly/render/vercel config)
- No `.env` file is committed — secrets live in `docker-compose.yml` shell expansion or are passed at `make` time
- No `.cursor/rules/`, no `.github/copilot-instructions.md`, no Cursor/Copilot configuration
