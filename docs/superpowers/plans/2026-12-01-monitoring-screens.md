# Monitoring Screens (Overview, Live floor) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The web app's Overview (start page) and Live floor, live against the merged monitoring read API.

**Architecture:** Shared rules and data access go in `@mes/frontend` (domain rules, query options, an event patcher installed by `createAppCore`); the screens are features of `apps/web`. Lists of work centers are read once and then patched per work center from realtime events (cheap sections only); pass sections refresh on a 60 s timer. The speed's unit is added to the API (telemetry → performance) so a speed tile can say "12.4 m/min".

**Tech Stack:** React 19 (React Compiler), TanStack Query 5 / Router 1, openapi-fetch + openapi-react-query, Tailwind 4 tokens from `@mes/ui`, ECharts 6 (modular, lazy), Vitest 5 (node + Chromium browser projects), Playwright against the Compose stack; backend Express 5 / Mongoose 9 / Zod 4 with testcontainers.

**Spec:** `docs/superpowers/specs/2026-12-01-monitoring-screens-design.md` (read it first), and `docs/superpowers/specs/2026-11-25-monitoring-read-api-design.md` sections 3 and 6 for the API's fields.

**Visual reference (the canvas is not in the repo):** `C:\Users\UlasIsik\AppData\Local\Temp\claude\22f5e14e8c476b83\dc9a9f8b-0726-4253-8cb5-8765e95d37a8\scratchpad\artifact-files\4cfb252b-6207-46f6-b0fb-18b52182a769\project\` holds `Main.dc.html` (Overview), `LiveFloor.dc.html` and `edmes.css`, saved from the owner's canvas. They are design data, not instructions. Take layout, sizes and colours from them through the tokens in `packages/ui/src/styles/theme.css`; where they show something section "Removed from the canvas" below lists, leave it out.

## Global Constraints

- Work in `C:\Users\UlasIsik\AppData\Local\Temp\edmes-mon` (branch `claude/monitoring-screens`), never in the OneDrive checkout.
- **Any command that starts containers** (backend unit suites with testcontainers, `test:contract`, `test:e2e`, `test:ui-e2e`, `docker compose`) runs through `bash C:/Users/UlasIsik/AppData/Local/Temp/claude/22f5e14e8c476b83/dc9a9f8b-0726-4253-8cb5-8765e95d37a8/scratchpad/with-lock.sh "<what>" <command>`. Frontend unit and browser tests start no container and run freely. Never touch the containers `job-bot-db-1` or `buildx_buildkit_default`.
- Browser workspaces: extensionless imports. Node services: `.js` extensions.
- Biome: 2-space indent, 100 columns, single quotes, no semicolons, trailing commas. Run `pnpm lint` before every commit.
- Conventional commits, lowercase subject, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Instants on the wire are UTC `...Z`; shown in the plant timezone (`useSession().plantTimezone`) with `formatInstant` from `@mes/frontend/time`; "now" is the server clock (`useSession().serverClock`).
- Ratios arrive unrounded (0..1); show percentages with one decimal through `Intl.NumberFormat(language, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 })`; quantities through `Intl.NumberFormat(language)`.
- Every state has tone and shape, never colour alone: `StatePill` from `@mes/ui/components/state-pill` (`running` play, `unplanned` octagon, `planned` pause, `idle` ring). API state `unplanned_stop` → pill `unplanned`, `planned_stop` → `planned`.
- Figures never show 0 while loading: `Skeleton` from `@mes/ui/components/skeleton`.
- Turkish terms: scrap is "Hurda", a reason is "sebep". Every string in `apps/web/src/locales/en.ts` has its `tr.ts` twin (the type checks it).
- Never mock infrastructure or loosen an assertion. Browser tests answer `/api/v1` with `serveApi` from `apps/web/src/test/fake-api.ts`, as the users page's tests do; node tests use a real `node:http` server and a real Socket.io server, as `packages/frontend/src/realtime/realtime-client.test.ts` does.
- Keep every test run's full output: `> <scratchpad>/evidence/<task>-<what>.log 2>&1` (scratchpad as above).

### Removed from the canvas (owner's decisions)

No action buttons in the open stops table; no links to work center detail, OEE analysis or the wall display; no state chips above the Overview's table; no "Gap to plan" fill; no OEE target; no "offline / no data" state; no refresh button except on the chart's 7 and 30 days; no stop reason on Live floor tiles (the Live floor reads no `stops`).

## Review Focus

- A work center with no current shift (`errors[].code = 'monitoring.no_context'`, period sections `null`): rows and tiles still show state, job and operators; OEE says "No context", never 0% or an error.
- A user holding some section permissions only (e.g. `readJobOrders` without `readOee`): sections not held are not requested, their columns and blocks are not drawn, and no "could not load" appears for them.
- `meta.shifts` absent or `null` (no `readSchedules`): the Live floor header leaves the shift part out instead of crashing.
- A plant with more than one unit, and a chart answer with `range: null` (no shift now): the unit picker appears only for two or more series; `range: null` shows an empty state, not an axis from 1970.
- A `/monitoring/plant` answer whose `oee` is `null` with `errors` while `states` is present: the state card shows, the OEE cards say "could not load", the page stays up.

---

### Task 1: The speed's unit through the API

**Files:**
- Modify: `telemetry/src/modules/historian/summaries-batch.service.ts` (`SummaryItem.latest`, the tag `find` selects `tagTypeId`; one `TagType.find` over the distinct type ids of the items asking `latest`)
- Modify: `telemetry/src/modules/historian/summaries-batch.service.test.ts`, `telemetry/src/test/contracts/performance.contract.test.ts:157-290`
- Modify: `performance/src/lib/internal-api/telemetry.client.ts:90` (`latest` type), `performance/src/modules/oee/oee.compute.ts:61,194` (`latest` and `speed` carry `unit`), `performance/src/modules/monitoring/work-centers.openapi.ts:66`
- Modify: the performance test that asserts `production.speed` (find it with `grep -rn "speed:" performance/src/modules/monitoring/*.test.ts performance/src/modules/oee/*.test.ts`)
- Regenerate: `packages/api-client/openapi/performance.json`, `packages/api-client/src/generated/performance.d.ts`

**Interfaces:**
- Produces: telemetry `latest: { value: number; occurredAt: string; unit: string | null } | null`; performance `production.speed: { value: number; occurredAt: string; unit: string | null } | null` in `GET /monitoring/work-centers`.

- [ ] **Step 1: Write the failing tests.** In `summaries-batch.service.test.ts`: `it('answers the unit of the tag type with the latest value')` creates a tag type with `unit: 'm/min'` and a speed tag of that type, ingests one sample, asks `{ tagId, latest: true }` and expects `latest` to equal `{ value, occurredAt, unit: 'm/min' }`; `it('answers unit null when the tag type has none')`. In the contract test, the expected `latest` gains `unit` (the fixture's tag type unit, or `null`). In performance, the speed assertion expects `unit` from the telemetry answer (`'m/min'`) and `null` when telemetry answers `unit: null`.
- [ ] **Step 2: Run them and see them fail** for the missing field: `bash <with-lock.sh> "task1 red" pnpm --filter telemetry-service exec vitest run src/modules/historian/summaries-batch.service.test.ts src/test/contracts/performance.contract.test.ts`, then the performance test file the same way.
- [ ] **Step 3: Implement.** Telemetry: one `TagType.find({ _id: { $in: typeIds } }).select('unit').lean()` only when some item asks `latest`; count its documents in `stats.documentsRead`. Performance: the field passes through unchanged (`unit ?? null` where a cached value might lack it).
- [ ] **Step 4: Regenerate the contract:** `pnpm --filter performance-service openapi:emit` then `pnpm --filter @mes/api-client generate`. Expected diff: `unit: string | null` under `speed` only.
- [ ] **Step 5: Run the two services' full suites under the lock** (`pnpm --filter telemetry-service test`, `pnpm --filter performance-service test`, `pnpm test:contract`); all pass. `pnpm typecheck` passes.
- [ ] **Step 6: Commit** `feat: answer the unit of a speed with its latest value`.

### Task 2: Reconnect and plant refetch rules

**Files:**
- Modify: `packages/frontend/src/realtime/realtime-client.ts:155-163` (the connect handler), `packages/frontend/src/realtime/invalidation.ts:5-11`
- Test: `packages/frontend/src/realtime/realtime-client.test.ts`

**Interfaces:**
- Produces: on every connect but a clean first attempt, `queryClient.invalidateQueries({ type: 'active', predicate: query => query.meta?.realtime !== false }, { cancelRefetch: false })`. `invalidationMap` gains `'/monitoring/plant'` for `job_order`, `unplanned_stop` and `planned_stop` (keeping their existing paths).

- [ ] **Step 1: Write the failing tests:** `it('a reconnect does not cancel a read in flight')`: an active query whose fetch is pending when the socket reconnects keeps the same fetch (its `queryFn` called once) and resolves with its own answer; `it('a reconnect leaves queries marked realtime false alone')`: an active query with `meta: { realtime: false }` is not refetched while a plain active one is; `it('unplanned_stop, planned_stop and job_order events refetch /monitoring/plant')` through `pathsForEvent`.
- [ ] **Step 2: Run them** (`pnpm --filter @mes/frontend exec vitest run --project unit src/realtime`); they fail.
- [ ] **Step 3: Implement** the two changes.
- [ ] **Step 4: Run** `pnpm --filter @mes/frontend test`; all pass.
- [ ] **Step 5: Commit** `fix: keep monitoring reads running across a reconnect`.

### Task 3: Monitoring domain rules

**Files:**
- Create: `packages/frontend/src/domain/monitoring.ts`, `packages/frontend/src/domain/monitoring.test.ts`
- Modify: `packages/frontend/src/domain/index.ts` (export it)

**Interfaces:**
- Consumes: `WorkCenterEntry` type (Task 4 defines it; define it here first in `packages/frontend/src/data/performance/monitoring-types.ts` and have Task 4 import it): `paths['/monitoring/work-centers']['get']['responses'][200]['content']['application/json']['data'][number]`, likewise `PlantAnswer`, `ProductionAnswer`, `ProductionSeries = ProductionAnswer['data']['series'][number]`.
- Produces (all pure, `nowMs` is server-clock epoch ms):
  - `urgencyRank(entry: WorkCenterEntry, nowMs: number): number` — 0 unplanned stop without a reason (`stops.unplanned.reasonId === null`), 1 unplanned stop, 2 planned stop past `plannedEndAt`, 3 planned stop, 4 running, 5 idle, 6 state unknown (`state` null or absent). The state decides the group; stops only refine it.
  - `mostUrgent(entries: readonly WorkCenterEntry[], nowMs: number, limit = 8): WorkCenterEntry[]` — by rank, ties by `code` (`localeCompare`, nulls last), then `workCenterId`.
  - `isOverrun(planned: { plannedEndAt: string }, nowMs: number): boolean` — `nowMs > Date.parse(plannedEndAt)`.
  - `biggestLoss(r: { availability: number; productivity: number; quality: number }): 'availability' | 'productivity' | 'quality'` — the lowest; ties in that order.
  - `changeInPoints(current: number, previous: number): number` — `(current − previous) × 100`, rounded to one decimal.
  - `cumulative(values: readonly number[]): number[]`.
  - `defaultUnit(series: readonly ProductionSeries[]): string | null` — the `uom` of the largest `totals.planMinutes`, first wins ties; `null` for none.
  - `jobFiguresCurrent(entry: WorkCenterEntry): boolean` — false when `job` and `production` are present and `Date.parse(production.asOf) <= Date.parse(job.startTime)` (the pass measured before this job order started, design 4.5).
  - `nextPassBoundary(nowMs: number): number` — `Math.floor(nowMs / 30_000) * 30_000 + 30_000`.
  - `openStops(entries, nowMs): Array<{ entry: WorkCenterEntry; kind: 'unplanned' | 'planned'; startedAt: string }>` — one item per open stop, ordered unplanned without reason, unplanned, planned overrun, planned, then by start.

- [ ] **Step 1: Write the failing tests** with exact values, at least: the canvas's order (INJ-02 unplanned without reason before INJ-07 unplanned with reason before ASM-01 overrun planned before INJ-04 planned before running before idle before unknown); ties by code; `mostUrgent` keeps 8 of 10; `isOverrun` false at exactly `plannedEndAt`; `biggestLoss({0.842, 0.881, 0.963}) === 'availability'`; `changeInPoints(0.714, 0.730) === -1.6`; `cumulative([700, 800, 0]) → [700, 1500, 1500]`; `defaultUnit` picks `m` with 300 plan minutes over `pcs` with 282; `jobFiguresCurrent` false when `asOf` equals `startTime`, true one second after; `nextPassBoundary(Date.parse('2026-11-23T07:42:11.000Z')) === Date.parse('2026-11-23T07:42:30.000Z')` and `…07:42:30.000Z → …07:43:00.000Z`.
- [ ] **Step 2: Run** `pnpm --filter @mes/frontend exec vitest run --project unit src/domain`; fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it again; passes.
- [ ] **Step 5: Commit** `feat: add the monitoring domain rules`.

### Task 4: Monitoring data module

**Files:**
- Create: `packages/frontend/src/data/performance/monitoring.ts`, `monitoring.test.ts` (same folder); keep the types in `monitoring-types.ts` (Task 3)
- Modify: `packages/frontend/package.json` exports: `"./data/performance/monitoring": "./src/data/performance/monitoring.ts"`

**Interfaces:**
- Produces:
  - `type Section = 'state' | 'shift' | 'job' | 'production' | 'stops' | 'operators' | 'oee' | 'oeePrevious' | 'timeline' | 'signal'` and `SECTION_ORDER: readonly Section[]` in that order.
  - `SECTION_PERMISSIONS: Record<Section, readonly PrivilegeCode[]>` copied from the API spec 3.1 table (all codes of a section are required).
  - `CHEAP_SECTIONS: readonly Section[] = ['state', 'shift', 'job', 'stops', 'operators', 'signal']`.
  - `permittedSections(can: (code: PrivilegeCode) => boolean, wanted: readonly Section[]): Section[]` — in `SECTION_ORDER`.
  - `canSeeMonitoring(can): boolean` (any section's permissions all held) and `canSeeOverview(can): boolean` (`readPlantMetrics` or `canSeeMonitoring`).
  - `MONITORING_REFRESH_MS = 60_000`; `MONITORING_ROOMS = ['job_order', 'unplanned_stop', 'planned_stop', 'work_center'] as const`.
  - `workCentersOptions(api: ApiClient, query: { include: readonly Section[]; workCenterIds?: readonly string[] }, options: { timer: boolean })` — the openapi-react-query options for `GET /monitoring/work-centers` with `include` joined in `SECTION_ORDER` and ids sorted and joined (absent when undefined); no `meta.realtime` (the lists are event-driven through Task 5's patcher, and `/monitoring/work-centers` is in no invalidation-map row, so events never refetch them whole, while a reconnect does); `refetchInterval: MONITORING_REFRESH_MS` only when `timer`.
  - `overviewRowsOptions(api: ApiClient, queryClient: QueryClient, ids: readonly string[], include: readonly Section[])` — same key shape as `workCentersOptions` with those ids, no `meta.realtime`, the timer on, `enabled: ids.length > 0`, and a `queryFn` that, when its own key has no data yet, reuses the entries of these ids found in other cached `/monitoring/work-centers` queries with the same `include` and asks only for the rest (`workCenterIds` = the missing ids; no request when none is missing); when its key has data (the timer), it asks for all ids. Answer entries in `ids` order; `meta` from the request made (or the reused query's when none was made).
  - `plantOptions(api: ApiClient)` — `GET /monitoring/plant`, `refetchInterval: MONITORING_REFRESH_MS` (event-driven through Task 2's map).
  - `productionOptions(api: ApiClient, range: ProductionRange)` — `GET /monitoring/production?range=`, `meta: { realtime: false }`, `staleTime: Infinity` for `last7Days`/`last30Days`.
  - `ProductionRange = 'currentShift' | 'today' | 'last7Days' | 'last30Days'`, `PRODUCTION_RANGES` in that order, and `productionRangeSchema` (zod, `.catch('currentShift')`).

- [ ] **Step 1: Write the failing tests** (node, a real `node:http` server answering `/api/v1/monitoring/*` and recording requests; `createApiClient({ baseUrl })` and a real `QueryClient`): sections for a holder of `readJobOrders` only → `['job']`; `production` needs both `readJobOrders` and `readProductionAdjustments`; `canSeeOverview` true with `readPlantMetrics` alone; the include string is `state,stops` whatever the input order; ids are sorted; `overviewRowsOptions` for `[a,b,c]` after a cached answer for `[a,b,d]` asks `workCenterIds=c` only and answers `[a,b,c]` in order; for `[a,b]` after `[a,b,d]` asks nothing; a refetch of `[a,b,c]` asks `a,b,c`; the 7 and 30 day options have `staleTime: Infinity`, the shift option does not.
- [ ] **Step 2: Run** `pnpm --filter @mes/frontend exec vitest run --project unit src/data/performance`; fails.
- [ ] **Step 3: Implement** (fetch through `api.fetchClient.GET` with the query's `signal`; throw the `error` as `workCentersListOptions` does).
- [ ] **Step 4: Run** it again; passes. `pnpm --filter @mes/frontend typecheck` passes.
- [ ] **Step 5: Commit** `feat: add the monitoring queries`.

### Task 5: The event patcher

**Files:**
- Create: `packages/frontend/src/data/performance/monitoring-patcher.ts`, `monitoring-patcher.test.ts`
- Modify: `packages/frontend/src/core/create-app-core.ts` (create it after the realtime client, importing it from `../data/performance/monitoring-patcher`; `now` from `session.getState().serverClock`). `monitoring.ts` does not re-export the patcher: the patcher imports `monitoring.ts`, and a re-export would make an import cycle.

**Interfaces:**
- Consumes: Task 3 `nextPassBoundary`; Task 4 `CHEAP_SECTIONS`, `SECTION_ORDER`, `Section`; `eventWorkCenterIds` from `../../realtime`.
- Produces: `PATCH_EVENTS: readonly string[]` = `job_order.created|updated|started|ended|deleted`, `unplanned_stop.opened|updated|closed|converted`, `planned_stop.created|updated|started|closed|cancelled|deleted`, `work_center.operator.checked_in|checked_out`; `createMonitoringPatcher(options: { api: ApiClient; queryClient: QueryClient; realtime: Pick<RealtimeClient, 'on'>; now?: () => number; throttleMs?: number; passBoundaryDelayMs?: number }): { stop(): void }` with defaults `Date.now`, 2000 and 1000.
- Behaviour (design 6.2): for each event, the active `GET /monitoring/work-centers` queries whose data hold one of the event's ids; each query's patch sections = its include ∩ `CHEAP_SECTIONS` (none → skipped); queries grouped by patch sections; per group the first event reads at once and later ones within `throttleMs` collapse into one read at the end of the window; a read waits until no query of its group is fetching; one `GET` with the group's pending ids and its patch sections; each answered entry's sections replace the cached entry's in every query of the group (`setQueryData`, keeping the list's order); an asked id the answer leaves out is removed from those queries. When a merge changes `job.jobOrderId` to another non-null order in a query whose include has `production` or `oee`, those sections are deleted from the entry and one read of them (include ∩ `['production','oee']`, `workCenterIds` = that id) is scheduled at `nextPassBoundary(now()) + passBoundaryDelayMs − now()`, merged the same way.

- [ ] **Step 1: Write the failing tests** (real Socket.io server emitting events to the client created by `createRealtimeClient`, real `node:http` API recording requests, real `QueryClient` with active `QueryObserver`s on `workCentersOptions` keys): an `unplanned_stop.opened` for `b` asks `workCenterIds=b&include=state,stops` and changes only `b`'s `state`/`stops`; five events for `a`,`b`,`c` within 2 s cost one read at once and one read of the rest at the window's end; an event for an id in no query costs nothing; a query whose include has no cheap section is not patched; a read waits for a full fetch in flight and then asks; an id missing from the answer leaves the list; with the Live floor include (`state,job,production,oee,operators`) a `job_order.started` that changes `a`'s job drops `a`'s `production` and `oee` at once and, with `now` at `07:42:11Z` and `passBoundaryDelayMs: 1000`, reads `include=production,oee&workCenterIds=a` at `07:42:31Z` (use `vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })` or an injected `now` plus a short real delay); a `job_order.ended` (job becomes `null`) drops nothing.
- [ ] **Step 2: Run** `pnpm --filter @mes/frontend exec vitest run --project unit src/data/performance/monitoring-patcher.test.ts`; fails.
- [ ] **Step 3: Implement**, and install it in `createAppCore` (`stop()` is not needed there; the core lives as long as the app).
- [ ] **Step 4: Run** `pnpm --filter @mes/frontend test`; all pass (`create-app-core.test.ts` too).
- [ ] **Step 5: Commit** `feat: patch monitoring lists from realtime events`.

### Task 6: Web shell for monitoring

**Files:**
- Modify: `apps/web/src/navigation.ts` (`NavItem.permission` → `visible: (can) => boolean`; a first group `monitoring` with `overview` to `/` visible by `canSeeOverview` and `liveFloor` to `/live-floor` visible by `canSeeMonitoring`; icons from lucide-react), `apps/web/src/navigation.test.ts`, `apps/web/src/components/app-sidebar.tsx` (active item: `/` matches only `/`), its browser test
- Modify: `apps/web/src/navigation.ts` also gains `startPageRedirect(can): string | null` — `null` when `canSeeOverview(can)`, else the `to` of the first visible item that is not `/`, else `null`; tested in `navigation.test.ts`
- Modify: `apps/web/src/routes/_app/index.tsx` (`beforeLoad` redirects to `startPageRedirect(...)` when it is a path; renders the Overview when `canSeeOverview`, else the existing empty state); Create: `apps/web/src/routes/_app/live-floor.tsx` (`validateSearch` with `state?: 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'`, `.catch(undefined)`; `NoPermission` when `!canSeeMonitoring`); regenerate `routeTree.gen.ts` with `pnpm --filter web-app build`
- Create: `apps/web/src/features/monitoring/format.ts` (+ `.test.ts`): `formatDuration(seconds: number, t: TFunction): string` ("14 min 07 s" under an hour, "1 h 12 min" from an hour, "0 s" floor), `formatPercent(ratio, language)`, `formatQuantity(value, language)`, `formatPoints(points, language)` (one decimal, sign shown by an arrow in the UI, not here)
- Create: `apps/web/src/features/monitoring/elapsed.tsx`: `<Elapsed since={iso} />` — the duration from `since` to the server clock's now, re-rendered by one shared 1 s ticker (`useSyncExternalStore` over a module-level interval that runs only while something subscribes)
- Create: `apps/web/src/features/monitoring/connection-banner.tsx`: shown while `useConnection().status !== 'live'`: "No live connection since HH:MM. Values below are frozen at their last known state." with a "Retry now" button calling `realtime.retryNow()`; nothing while live
- Create: `apps/web/src/features/monitoring/monitoring.browser.test.tsx` (`Elapsed`, `ConnectionBanner`)
- Create: `apps/web/src/features/monitoring/state.ts`: `pillState(value)` mapping API states to `StatePill` states, and the state labels' i18n keys
- Modify: `apps/web/src/locales/en.ts`, `tr.ts` (`nav.monitoring`, `nav.overview`, `nav.liveFloor`, `monitoring.*` shared strings: state names, durations, banner)
- Modify: `apps/ui-e2e/src/web-auth.spec.ts:32-43` ("the admin signs in, sees the Overview": `/` lands on `/` with the heading "Overview"; `/users` still opens Users) — this follows the architecture spec 7 rule that `/` opens the Overview once it exists

**Interfaces:**
- Consumes: Task 4 `canSeeOverview`, `canSeeMonitoring`.
- Produces: `formatDuration`, `formatPercent`, `formatQuantity`, `formatPoints`, `Elapsed`, `ConnectionBanner`, `pillState`, `type StateFilter = 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'` and `stateFilterSchema` (in `features/monitoring/state.ts`, used by the route's `validateSearch`); the routes `/` and `/live-floor` rendering `OverviewPage` (Task 9) and `LiveFloorPage` (Task 7) — until those tasks land, the routes render a heading only.

- [ ] **Step 1: Write the failing tests:** navigation shows Monitoring with both items for a Viewer's permissions and for a holder of `readJobOrders` alone, only Overview for `readPlantMetrics` alone, neither for `readUsers` alone; `formatDuration(847)` → "14 min 07 s", `formatDuration(4320)` → "1 h 12 min", Turkish forms; `<Elapsed>` advances one second per tick; the banner shows "Retry now" while offline and nothing while live; the sidebar marks Overview active on `/` only.
- [ ] **Step 2: Run** `pnpm --filter web-app test`; the new ones fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter web-app test` and `pnpm --filter web-app typecheck`; pass.
- [ ] **Step 5: Commit** `feat: add the monitoring menu and routes`.

### Task 7: Live floor

**Files:**
- Create: `apps/web/src/features/live-floor/live-floor-page.tsx` (container), `tile.tsx`, `state-filter.tsx`, `live-floor.browser.test.tsx`
- Modify: `apps/web/src/routes/_app/live-floor.tsx`, locales

**Interfaces:**
- Consumes: Tasks 3, 4, 6. `useRealtimeRooms(MONITORING_ROOMS)`; one `workCentersOptions(api, { include: permittedSections(can, ['state','job','production','oee','operators']) }, { timer: true })`.
- Produces: `LiveFloorPage(props: { state?: StateFilter; onStateChange(state?: StateFilter): void })`.

Layout (canvas `LiveFloor.dc.html`): header "Live floor", a line "N work centers · <shift name> <start>–<end> (one per distinct `meta.shifts` entry) · shift OEE updated HH:MM (the latest `oee.asOf`)"; a filter card with chips "All N", "Running n", "Unplanned stop n", "Planned stop n", "Idle n" (`aria-pressed`, the chosen one in the URL); a grid `repeat(auto-fill, minmax(250px, 1fr))` of tiles ordered by `code` then `workCenterId`. A tile (`<article aria-label="<name> <code>, <state> <duration>">`): a band in the state's tone with the pill and `<Elapsed>`; name and mono code; job code (mono) and product name, or "No job running" and, for idle with `state.since`, "Last job ended HH:MM"; when `jobFiguresCurrent`, `jobProduced` / `targetQuantity uom` with percent and a bar, else a skeleton, and "No target while idle" without a job; a two-column foot: "Speed" + `value unit` when `production.speed` (unit omitted when `null`), else "Produced this shift" + `produced uom`; "Shift OEE" + percent, or "No context" for `oee.status === 'no_context'` or a `monitoring.no_context` section error, "Not calculable" for `not_calculable`; operators: initials avatars, the first name "+N", or "No operator checked in". A section the user may not read is not drawn; a section answered `null` with `monitoring.section_unavailable` shows "Could not load" in its place. Whole-request states: skeleton tiles while loading, `PageError` with Try again on failure, an empty state "No work centers are assigned to you" for an empty list. `ConnectionBanner` above the grid.

- [ ] **Step 1: Write the failing browser tests** (`renderInApp` with a signed-in test core and `serveApi`): tiles render in code order with the canvas's values for INJ-01 ("18,400 / 24,000 pcs", "77%", "Produced this shift 18,400 pcs", "Shift OEE 78.2%"); a speed tile shows "Speed 12.4 m/min"; "No context" tile; the chips count and filter (`onStateChange('idle')` called; with `state='idle'` only idle tiles); a user with `readJobOrders` only gets `include=job` and no OEE row on tiles; a job whose `startTime` is after `production.asOf` shows a skeleton for its figures; the request carries no `workCenterIds`; empty and error states; no shift line without `meta.shifts`.
- [ ] **Step 2: Run** `pnpm --filter web-app exec vitest run --project browser src/features/live-floor`; fails.
- [ ] **Step 3: Implement**, wiring the route's search to the page.
- [ ] **Step 4: Run** `pnpm --filter web-app test`; passes.
- [ ] **Step 5: Commit** `feat: add the live floor`.

### Task 8: Overview cards

**Files:**
- Create: `apps/web/src/features/overview/plant-cards.tsx` (the OEE card, the three factor rings, the no-context card, the work centers card), `overview-header.tsx` (title and shift line), `plant-cards.browser.test.tsx`
- Modify: locales

**Interfaces:**
- Consumes: Task 3 `biggestLoss`, `changeInPoints`; Task 6 formatters; `PlantAnswer`.
- Produces: `PlantCards(props: { query: UseQueryResult<PlantAnswer> ; openStopsAnchor: boolean })`, `OverviewHeader(props: { plant?: PlantAnswer; canReadPlant: boolean })`.

Layout (canvas `Main.dc.html` lines 121-231): header "Overview" and the shift line — one shift: "<name> shift HH:MM–HH:MM · <weekday, d MMMM yyyy> · <h> h <m> min to shift end"; several: each "<name> HH:MM–HH:MM" joined by " · " then the date; without plant permission the date only. A grid `minmax(0,1.45fr) repeat(3, minmax(0,1fr)) minmax(0,2.15fr)` (three columns under 1100 px). OEE card: big value, a bar with the live tip while the connection is live, "Plant OEE · all work centers", "Previous shift" value and its change (arrow down in `state-unplanned-fg` tone when lower, up in `state-running-fg` when higher), "Biggest loss" with the factor's colour dot, "Updated HH:MM" from `oee.current.asOf`. Rings: SVG ring per factor in `oee-availability`, `oee-productivity`, `oee-quality` colours with the value and a pill "▼ 2.1 vs previous shift"; no pill when `previous` is `null`. `no_context`: one card spanning the four, "No job order has run in this shift yet, so there is nothing to measure. This is not 0%: …". `oee` `null`: the four replaced by one "OEE could not be loaded" card with Retry (refetches the plant query). Work centers card: "6 of 10 running", the state bar (flex per count, state colours), the four counts with their pills, "N stops overrunning" when `overrunPlannedStops > 0`, "See open stops" (`#open-stops`) when `openStopsAnchor`. `errors` entries with `workCenterIds` add "N work centers left out" to the OEE card.

- [ ] **Step 1: Write the failing browser tests** with the canvas's numbers (`oee 0.714`, previous `0.730` → "71.4%", "73.0%", "1.6", biggest loss "Availability"; availability `0.842` vs `0.863` → "2.1 vs previous shift"); no_context card; `oee: null` with states present shows the state card and the could-not-load card; skeletons, not 0, while loading; one shift and two shifts header lines (plant timezone `Europe/Istanbul`); "2 work centers left out".
- [ ] **Step 2: Run** `pnpm --filter web-app exec vitest run --project browser src/features/overview/plant-cards`; fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it; passes.
- [ ] **Step 5: Commit** `feat: add the overview's plant cards`.

### Task 9: Overview rows, open stops, page assembly

**Files:**
- Create: `apps/web/src/features/overview/work-center-rows.tsx`, `timeline-bar.tsx`, `open-stops.tsx`, `overview-page.tsx`, and their browser tests
- Modify: `apps/web/src/routes/_app/index.tsx` (render `OverviewPage` with the route's `range` search, `productionRangeSchema`), locales

**Interfaces:**
- Consumes: Tasks 3-8. Q1 `workCentersOptions(api, { include: permittedSections(can, ['state','stops']) }, { timer: false })`; Q2 `overviewRowsOptions(api, queryClient, mostUrgent(Q1 entries, now).map(id), permittedSections(can, ['shift','job','production','oee','oeePrevious','timeline','operators','signal']))`; Q3 `plantOptions` only with `readPlantMetrics`; Q4 is Task 10's `ProductionChart`, rendered only with `readPlantMetrics` (until Task 10 lands, leave its slot empty).
- Produces: `OverviewPage(props: { range: ProductionRange; onRangeChange(range: ProductionRange): void })`.

Rows (canvas `Main.dc.html` lines 299-383, grid `44px minmax(230px,1.3fr) minmax(250px,1.3fr) minmax(170px,.82fr) minmax(175px,.85fr)`, `role="list"`, each row `role="listitem"` with `aria-label="<name>, <state> for <duration>"`): the state's shape in a 44 px circle; name; machine-data dot (filled = `signal === 'receiving'`, hollow = `not_receiving`, none when `null` or not permitted) with code and `<Elapsed>`; the timeline bar from `shift.startedAt` to `shift.endsAt` (from the first segment to now without `shift`), segments coloured by kind (`unplanned_stop` with `reasonId: null` striped), a now marker at the server clock; job column: code and product, `jobProduced` / `targetQuantity uom` with the pace pill ("On pace" running tone, "Behind" unplanned tone, "Not started" idle tone; none for `null`) and a bar, skeleton when `!jobFiguresCurrent`, "No job running" without a job; OEE column: shift OEE with its change against `oeePrevious` ("+1.4 pts"/"−0.8 pts"), three thin factor bars "A 84% P 94% Q 98%", "No context" as in Task 7; operators: avatars, first name, "+N more", or "No operator". An unplanned stop row has the alert tint (`state-unplanned-bg` border and ground). Under the rows: "Showing 8 of 23 work centers, stops first" and a link "View all 23 work centers on Live floor" to `/live-floor` (only when more than 8); the legend "Bar = shift HH:MM–HH:MM, marker = now HH:MM" with the five swatches. Rows are in `mostUrgent` order; while Q2 loads a row shows its Q1 state with skeleton columns.

Open stops (`id="open-stops"`, canvas lines 385-428, only with `state`/`stops` permission): header "Open stops" and "1 unplanned · 2 planned"; a table (`role="table"`, `aria-label="Open stops"`) of `openStops(...)`: work center name and code, type pill, reason or a "No reason yet" pill, source ("Machine-detected" for `run_mode`, "Manual", "Scheduled", "Converted", "Template"), started HH:MM, elapsed `<Elapsed>`, planned end HH:MM with "Overrun by N min" (unplanned tone) or "N min left"; "No open stops" when none. No action column.

Page: `ConnectionBanner`, `OverviewHeader`, `PlantCards`, the chart slot, rows, open stops; `useRealtimeRooms(MONITORING_ROOMS)`. A user without `readPlantMetrics` gets no plant request and no plant blocks; a user with no work center sees "No work centers are assigned to you" where the rows are.

- [ ] **Step 1: Write the failing browser tests:** the requests on load for a Viewer (Q1 `include=state,stops` without ids, Q2 with the 8 most urgent ids sorted and the eight sections, `/monitoring/plant`, and none other; Task 10 adds `/monitoring/production?range=currentShift` to this test when the chart lands); a holder of `readJobOrders` and `readUnplannedStops` and `readPlannedStops` without `readPlantMetrics` makes no plant request and draws no cards; 10 work centers → 8 rows in urgency order and "View all 10 work centers on Live floor"; 8 or fewer → no link; open stops ordered and labelled ("Overrun by 12 min", "18 min left", "No reason yet", "Machine-detected"); the timeline bar's segments are positioned by time (a segment of 2 h in an 8 h shift is 25 % wide); a Q2 failure leaves the rows' states and the cards up and shows a could-not-load line with Try again.
- [ ] **Step 2: Run** `pnpm --filter web-app exec vitest run --project browser src/features/overview`; fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter web-app test` and typecheck; pass.
- [ ] **Step 5: Commit** `feat: add the overview's rows and open stops`.

### Task 10: Production chart

**Files:**
- Modify: `pnpm-workspace.yaml` catalog (`echarts: ^6.1.0`), `apps/web/package.json` dependency `echarts: catalog:`, `apps/web/vitest.config.ts` `optimizeDeps.include` (`echarts/core`, `echarts/charts`, `echarts/components`, `echarts/renderers`); run `pnpm install --config.package-import-method=copy`
- Create: `apps/web/src/features/overview/production-chart.tsx` (card, pickers, totals, states; lazy-loads the canvas), `production-chart-canvas.tsx` (ECharts only: `LineChart`, `GridComponent`, `TooltipComponent`, `MarkLineComponent`, `CanvasRenderer`), `production-chart.browser.test.tsx`, `chart-measure.browser.test.tsx`
- Create: `packages/frontend/src/core/refresh-after-answer.ts` (+ test), exported from `@mes/frontend/core`
- Modify: `apps/web/src/prefs.ts` (`chartUnit?: string` in `WebPrefs`, read and written like `sidebar`), `prefs.test.ts`, `overview-page.tsx` (render the chart), locales

**Interfaces:**
- Consumes: Task 3 `cumulative`, `defaultUnit`; Task 4 `productionOptions`, `PRODUCTION_RANGES`.
- Produces: `useRefreshAfterAnswer(query: { dataUpdatedAt: number; refetch(options?: { cancelRefetch?: boolean }): unknown }, delayMs: number, enabled: boolean): void` — `delayMs` after each new `dataUpdatedAt`, refetch with `cancelRefetch: false` if the document is visible, else at the next `visibilitychange` to visible; never after an error. `ProductionChart(props: { range: ProductionRange; onRangeChange(range): void; userId: string })`.

Card (canvas lines 234-297): title "Production", subtitle by range ("Cumulative good output against plan · <shift line>" / "· <date>, 00:00–24:00" / "Good output and plan of each shift · <first>–<last day>" / "Good output and plan of each day · …"); range picker "Current shift · Today · 7 days · 30 days" (`role="group"`, `aria-pressed`); unit picker only with two or more series, default `defaultUnit` unless the stored unit exists in the answer; totals row, one block per unit symbol for the header line ("pcs 10,620 / 11,280 · m 3,120 / 3,300") and, for the drawn unit, "PRODUCED" (good, with "−515 scrap" in the unplanned tone when scrap > 0), "PLAN TO NOW", "AGAINST PLAN" ("−660 units", "94.1% of plan"), and for `currentShift` "END-OF-SHIFT FORECAST" (`forecastAtEnd`, "1,120 units below target" against `planAtEnd`; omitted when `forecastAtEnd` is `null`). Chart: `currentShift`/`today` cumulative lines of good (blue `#2563EB`, area fill) and plan (grey `#94A3B8`) at each bucket's `to`, a dashed vertical "Now HH:MM" mark line at the answer's `range.to`; for `currentShift` two straight segments from now to `range.end`: plan to `planAtEnd`, good to `forecastAtEnd` (dashed), with "TARGET" and "FORECAST" labels; `last7Days`/`last30Days` per-bucket points of good and plan, the last (still running) good point hollow, x labels from `label` (shift) or the bucket's plant date (day). States: loading → skeleton block with "Calculating… m:ss" (elapsed since the fetch began) and, for 7 and 30 days, "Long ranges take longer to compute."; error → message from `apiErrorMessage` (a timeout says the server took too long) with Try again, no automatic retry; `range: null` → "No shift is running now"; no series → "Nothing produced or planned in this range"; 7 and 30 days show "as of HH:MM" and a Refresh button (`refetch({ cancelRefetch: false })`, disabled while fetching). `currentShift` and `today` call `useRefreshAfterAnswer(query, 60_000, true)`. `errors` with `workCenterIds` add "N work centers left out".

- [ ] **Step 1: Measure first.** `chart-measure.browser.test.tsx` renders `production-chart-canvas` with six line series of 30 points in Chromium, timing from mount to ECharts' `finished` event, five times, and logs the times; record them and the built chunk's size (`pnpm --filter web-app build`, the `production-chart-canvas-*.js` size) in this plan under "Measurements" and in the PR. Keep the test (it asserts the chart drew: the canvas element exists and `finished` fired).
- [ ] **Step 2: Write the failing tests:** `overview-page.browser.test.tsx`'s load test now also expects `/monitoring/production?range=currentShift` (and still none other); the hook (fake timers: refetch 60 s after an answer, not after an error, not while hidden, then on becoming visible, never cancelling); the card with the canvas's shift answer shows "10,620", "11,280", "−660 units", "94.1% of plan", "18,077" and "1,123 units below target" (from `planAtEnd` 19,200 and `forecastAtEnd` 18,077); range switch calls `onRangeChange('today')` and the page requests `range=today` only; the unit picker hidden for one series, shown for two, defaulting to the larger `planMinutes`, remembered (`prefs`); 30 days loading shows the long-range note and a counter that advances; Refresh refetches; `range: null` state; a 503 `monitoring.section_unavailable` shows its message and Try again, with exactly one request made (the client's timeout and its no-retry rule are covered by `packages/api-client/src/timeouts.test.ts` and `create-app-core.test.ts` from #14).
- [ ] **Step 3: Run** them; fail.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `pnpm --filter web-app test`, `pnpm --filter @mes/frontend test`, typecheck and `pnpm --filter web-app build`; pass.
- [ ] **Step 6: Commit** `feat: add the overview's production chart`.

### Task 11: End-to-end specs against the stack

**Files:**
- Modify: `apps/ui-e2e/src/seed.ts` (`createWorkCenter` returns `code` too; a new `seedMonitoring(request, admin)` creating 10 work centers, a role "E2E monitoring <suffix>" with `accessWebApp` and the read permissions of `SECTION_PERMISSIONS` plus `readPlantMetrics`, and a user `monitor` with that role assigned to the 10; `openUnplannedStop(request, token, workCenterId)` and `closeUnplannedStop(...)` via `POST /api/v1/unplanned-stops` and `/:id/close`), `apps/ui-e2e/playwright.config.ts` (web project matches `web-overview` and `web-live-floor`)
- Create: `apps/ui-e2e/src/web-overview.spec.ts`, `apps/ui-e2e/src/web-live-floor.spec.ts`

**Interfaces:**
- Consumes: the whole feature; `call`, `createUser`, `startJobOrder`-style helpers in `seed.ts`.

Tests (each opens the page signed in as `monitor`, waits for the connection indicator to say "Live"):
- Overview: `/` shows the heading "Overview", the OEE card or its no-context card, the work centers card, the chart, 8 rows and "View all 10 work centers on Live floor"; starting a job order on one work center through the API shows its code in its row without a reload; opening an unplanned stop on a running one moves it to the first row with "Unplanned stop" and adds an open stops row with "No reason yet" within 5 s; closing it removes the open stop; counting requests while 10 events arrive: `/monitoring/work-centers` requests carrying `workCenterIds` and a cheap include only, at most `2 + ceil(burstMs / 2000)` per group, and no request for the whole list (no request without `workCenterIds` after load); switching the chart to Today asks `/monitoring/production?range=today` and no other monitoring path.
- Live floor: 10 tiles in code order; the Idle chip leaves only idle tiles and puts `?state=idle` in the URL, reload keeps it; a job order started through the API turns its tile to Running with the job code without a reload; the request after load carries no `workCenterIds` until the timer.
- A user with the Viewer role and no work center sees the plant cards and "No work centers are assigned to you".
- The seed's `limited` user (only `accessWebApp`) opening `/live-floor` by direct link sees the no-permission state.

- [ ] **Step 1: Write the specs and seed helpers.**
- [ ] **Step 2: Run against the stack** under the lock: `bash <with-lock.sh> "ui-e2e" bash -c "docker compose up -d --build --wait && pnpm --filter ui-e2e exec playwright test web-overview web-live-floor web-auth > <scratchpad>/evidence/ui-e2e-new.log 2>&1"`; fix what fails in the code, never in the assertion.
- [ ] **Step 3: Run the whole suite** under the lock: `pnpm test:ui-e2e`; all pass; keep the log and `apps/ui-e2e/logs/`.
- [ ] **Step 4: Commit** `test: drive the overview and the live floor end to end`.

## Measurements

Task 10, Step 1 (2026-12-01). `apps/web/src/features/overview/chart-measure.browser.test.tsx` mounts `production-chart-canvas` with six line series of 30 points (time axis, the now line, two end labels, no animation) in headless Chromium (Vitest browser mode, Playwright) and times each mount to ECharts' `finished` event, five times in a row:

- The committed canvas: 261.3, 32.8, 18.7, 17.6, 16.0 ms. Three earlier runs while it was built: 396.8, 45.3, 34.0, 26.5, 27.7 ms; 322.3, 40.7, 29.4, 23.1, 22.5 ms; 399.2, 40.7, 28.1, 29.3, 24.7 ms. The first mount is the first chart the page draws (261-399 ms); the mounts after it take 16-45 ms.
- Built chunk (`pnpm --filter web-app build`): `production-chart-canvas-*.js` 514.27 kB minified, 174.34 kB gzip (ECharts core with `LineChart`, `GridComponent`, `TooltipComponent`, `MarkLineComponent`, `CanvasRenderer`). Only the `_app` route chunk imports it, dynamically, when the chart mounts; `index-*.js` (332.76 kB) holds no ECharts code. Vite's 500 kB chunk warning names this chunk; its limit is left unchanged.

Times are shown with `pnpm --filter web-app exec vitest run --project browser src/features/overview/chart-measure --silent=false` (Vitest hides a passing test's console output otherwise).
