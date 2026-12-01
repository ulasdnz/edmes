# Test Scenarios: monitoring-screens

> Generated: 2026-12-01 | Spec: docs/superpowers/specs/2026-12-01-monitoring-screens-design.md | Plan: docs/superpowers/plans/2026-12-01-monitoring-screens.md
> Status: READY
> Immutable after implementation starts.
>    To change: update this file, then re-run /write-scenario-tests.

---

## SummariesBatch.latest unit (telemetry)
> target: telemetry/src/modules/historian/summaries-batch.service.test.ts
> plan-task: 1

### happy path
- speed tag whose tag type has `unit: 'm/min'`, item `{ latest: true }` → `latest` = `{ value, occurredAt, unit: 'm/min' }`
- tag type without a unit → `latest.unit` is `null`
- tag without any sample → `latest` is `null` (no unit object)

### edge cases
- [HIGH] items not asking `latest` → no tag type read is made (documents read unchanged)
- [HIGH] many tags of the same tag type → one tag type `find`, whatever the number of items

## SummariesBatch.latest unit (internal contract)
> target: telemetry/src/test/contracts/performance.contract.test.ts
> plan-task: 1

### happy path
- [CRITICAL] `POST /internal/v1/historian/summaries:batch` with `latest: true` → answer's `latest` carries `unit` as performance's client parses it

## Monitoring.workCenters production.speed unit (performance)
> target: performance/src/modules/monitoring/work-centers.service.test.ts
> plan-task: 1

### happy path
- speed-measured work center, telemetry `latest.unit: 'm/min'` → `production.speed` = `{ value, occurredAt, unit: 'm/min' }`
- telemetry `latest.unit: null` → `production.speed.unit` is `null`
- count-based work center → `production.speed` is `null`

### edge cases
- [HIGH] a pass cached without `unit` → `production.speed.unit` is `null`, not absent

## RealtimeClient.reconnect
> target: packages/frontend/src/realtime/realtime-client.test.ts
> plan-task: 2

### happy path
- reconnect after a drop → active queries without `meta.realtime === false` refetch once, after the rooms are joined

### edge cases
- [HIGH] an active query fetching when the socket reconnects → its fetch is not cancelled; queryFn called once; it resolves with its own answer
- [HIGH] an active query with `meta: { realtime: false }` → not refetched on reconnect
- clean first connect → nothing refetched

## InvalidationMap.monitoring plant
> target: packages/frontend/src/realtime/realtime-client.test.ts
> plan-task: 2

### happy path
- `unplanned_stop.opened` → paths include `/monitoring/plant`
- `planned_stop.started` → paths include `/monitoring/plant`
- `job_order.started` → paths include `/job-orders` and `/monitoring/plant`

## Domain.urgency
> target: packages/frontend/src/domain/monitoring.test.ts
> plan-task: 3

### happy path
- unplanned stop with `reasonId: null` → rank 0
- unplanned stop with a reason → rank 1
- planned stop past `plannedEndAt` → rank 2
- planned stop not past its end → rank 3
- running → rank 4; idle → rank 5; `state` null or absent → rank 6
- `mostUrgent` of 10 → 8 entries in rank order
- same rank → ordered by `code`, `null` codes last, then `workCenterId`

### boundaries
- `nowMs === Date.parse(plannedEndAt)` → not overrun; one millisecond later → overrun
- `mostUrgent` of 8 or fewer → all of them

### edge cases
- [HIGH] state `running` with a stale `stops.unplanned` present → ranked by state (running), stops only refine within a state group

## Domain.figures
> target: packages/frontend/src/domain/monitoring.test.ts
> plan-task: 3

### happy path
- `biggestLoss({ availability: 0.842, productivity: 0.881, quality: 0.963 })` → `'availability'`
- `changeInPoints(0.714, 0.730)` → `-1.6`
- `cumulative([700, 800, 0])` → `[700, 1500, 1500]`
- `defaultUnit` with `m` 300 plan minutes and `pcs` 282 → `'m'`; no series → `null`

### boundaries
- `biggestLoss` with equal lowest factors → availability before productivity before quality
- `defaultUnit` tie on `planMinutes` → the first series
- `jobFiguresCurrent`: `production.asOf === job.startTime` → false; one second after → true
- `jobFiguresCurrent`: no `job` or no `production` → true
- `nextPassBoundary(07:42:11Z)` → `07:42:30Z`; `nextPassBoundary(07:42:30Z)` → `07:43:00Z`

## Domain.openStops
> target: packages/frontend/src/domain/monitoring.test.ts
> plan-task: 3

### happy path
- entries with one unplanned and two planned stops → three items: unplanned without reason, unplanned, planned overrun, planned; ties by start
- entry with neither stop → no item

## MonitoringData.sections
> target: packages/frontend/src/data/performance/monitoring.test.ts
> plan-task: 4

### happy path
- holder of `readJobOrders` only, wanted all → `['job']`
- `include` string → sections in fixed order (`state,stops` whatever the input order)
- `workCenterIds` → sorted and comma-joined; absent when not given

### constraints
- [CRITICAL] `production` without `readProductionAdjustments` → not permitted
- [CRITICAL] `state` or `stops` without both `readUnplannedStops` and `readPlannedStops` → not permitted
- [CRITICAL] `timeline` needs `readJobOrders`, `readUnplannedStops` and `readPlannedStops`

### authorization
- `canSeeOverview` with `readPlantMetrics` alone → true
- `canSeeMonitoring` with `readUsers` alone → false

## MonitoringData.overviewRows
> target: packages/frontend/src/data/performance/monitoring.test.ts
> plan-task: 4

### happy path
- `[a,b,c]` after a cached answer for `[a,b,d]` with the same include → one request `workCenterIds=c`; answer `[a,b,c]` in that order
- `[a,b]` after `[a,b,d]` → no request
- refetch of `[a,b,c]` (its key has data) → request `workCenterIds=a,b,c`
- `ids` empty → query disabled, no request

### edge cases
- [HIGH] cached entries of a query with another include → not reused

## MonitoringData.production
> target: packages/frontend/src/data/performance/monitoring.test.ts
> plan-task: 4

### happy path
- `last7Days` and `last30Days` options → `staleTime: Infinity`; `currentShift` and `today` → default staleTime
- every production option → `meta.realtime === false`
- `productionRangeSchema` with an unknown value → `'currentShift'`

## MonitoringPatcher
> target: packages/frontend/src/data/performance/monitoring-patcher.test.ts
> plan-task: 5

### happy path
- `unplanned_stop.opened` for `b` in a list with include `state,stops` → request `workCenterIds=b&include=state,stops`; only `b`'s `state` and `stops` change; list order kept
- Live floor include `state,job,production,oee,operators` → patch include `state,job,operators`

### constraints
- event for an id in no active monitoring query → no request
- query whose include has no cheap section → not patched, no request
- event without `workCenterId` → no request

### boundaries
- [HIGH] five events for `a`,`b`,`c` within 2 s → one request at once, one request for the rest at the window's end

### edge cases
- [HIGH] a full fetch of the list in flight when an event arrives → the patch request waits for it, then asks
- [HIGH] an asked id missing from the answer → removed from that list
- [HIGH] `job_order.started` changes `a`'s `job.jobOrderId` to another order (list includes `production`,`oee`) → `a`'s `production` and `oee` removed at once; one request `include=production,oee&workCenterIds=a` at the next 30 s boundary + 1 s (now `07:42:11Z` → `07:42:31Z`); its answer merged
- `job_order.ended` (job becomes `null`) → production and oee kept, no extra request
- two lists with different patch sections (Overview Q1 and rows) → one request per group, each merged into its own list

## Navigation.monitoring
> target: apps/web/src/navigation.test.ts
> plan-task: 6

### authorization
- [CRITICAL] Viewer's permissions → Monitoring group with Overview and Live floor
- [CRITICAL] `readJobOrders` only → Overview and Live floor (any section permission opens both)
- [CRITICAL] `readPlantMetrics` only → Overview only
- [CRITICAL] `readUsers` only → no Monitoring group

## Sidebar.active
> target: apps/web/src/components/app-sidebar.browser.test.tsx
> plan-task: 6

### happy path
- on `/` → Overview item active; on `/live-floor` → Live floor active, Overview not

## Routes.startPage
> target: apps/web/src/navigation.test.ts
> plan-task: 6

### authorization
- [CRITICAL] `startPageRedirect` for a user who can see the Overview → `null` (the Overview renders at `/`)
- [CRITICAL] `startPageRedirect` for a holder of `readUsers` only → `/users`
- [CRITICAL] `startPageRedirect` for a holder of no menu permission → `null` (the empty state)

## Routes.liveFloorGuard
> target: apps/ui-e2e/src/web-live-floor.spec.ts
> plan-task: 11

### authorization
- [CRITICAL] `/live-floor` by direct link without any section permission (the seed's `limited` user) → no-permission state

## Format.monitoring
> target: apps/web/src/features/monitoring/format.test.ts
> plan-task: 6

### happy path
- `formatDuration(847)` → "14 min 07 s"; `formatDuration(4320)` → "1 h 12 min"; Turkish forms
- `formatPercent(0.714, 'en')` → "71.4%"; `'tr'` → "%71,4"

### boundaries
- `formatDuration(3599)` → "59 min 59 s"; `formatDuration(3600)` → "1 h 00 min"; negative → "0 s"

## Elapsed and ConnectionBanner
> target: apps/web/src/features/monitoring/monitoring.browser.test.tsx
> plan-task: 6

### happy path
- `<Elapsed since>` → advances one second per tick on the server clock
- connection offline → banner "No live connection since HH:MM" with "Retry now" calling `realtime.retryNow()`
- connection live → no banner

## LiveFloor
> target: apps/web/src/features/live-floor/live-floor.browser.test.tsx
> plan-task: 7

### happy path
- one request `include=state,job,production,operators,oee` without `workCenterIds` for a Viewer
- tiles in `code` order; INJ-01 → "18,400 / 24,000 pcs", "77%", "Produced this shift 18,400 pcs", "Shift OEE 78.2%"
- speed tile with `unit: 'm/min'` → "Speed 12.4 m/min"; `unit: null` → "Speed 12.4"
- chips "All 10", "Running 6", "Unplanned stop 1", "Planned stop 2", "Idle 1"; clicking Idle → `onStateChange('idle')`; `state='idle'` → idle tiles only
- idle tile with `state.since` → "No job running", "Last job ended HH:MM" in the plant timezone

### edge cases
- [HIGH] `oee.status 'no_context'` or a `monitoring.no_context` error → "No context", never 0%
- [HIGH] job `startTime` after `production.asOf` → skeleton for the job figures
- [HIGH] section `null` with `monitoring.section_unavailable` → "Could not load" in its place, other sections shown
- no `meta.shifts` → header without a shift part
- empty list → "No work centers are assigned to you"; request failure → page error with Try again

### authorization
- [CRITICAL] holder of `readJobOrders` only → `include=job`; tiles show no OEE and no state band text from missing sections, and no "could not load"

## PlantCards
> target: apps/web/src/features/overview/plant-cards.browser.test.tsx
> plan-task: 8

### happy path
- `oee.current.oee 0.714`, previous `0.730` → "71.4%", "73.0%", change "1.6" down, biggest loss "Availability", "Updated HH:MM"
- availability `0.842` vs `0.863` → "2.1 vs previous shift" down
- `states` 6/1/2/1 of 10, `overrunPlannedStops 1` → "6 of 10 running", the four counts, "1 stop overrunning"
- one shift → "<name> shift HH:MM–HH:MM · <date> · H h MM min to shift end"; two shifts → each "<name> HH:MM–HH:MM" then the date

### edge cases
- [HIGH] `oee.current.status 'no_context'` → one no-context card, not 0%
- [HIGH] `oee: null` with `states` present → work centers card shown, OEE "could not be loaded" with Retry
- `oee.previous` null → no change pills
- `errors` entry with two `workCenterIds` → "2 work centers left out"
- loading → skeletons, no "0"

## OverviewRows
> target: apps/web/src/features/overview/work-center-rows.browser.test.tsx
> plan-task: 9

### happy path
- 10 work centers → 8 rows in urgency order, "Showing 8 of 10 work centers, stops first", link "View all 10 work centers on Live floor" to `/live-floor`
- row: shape, name, code, elapsed, job code and product, "6,150 / 20,000 pcs", pace pill "Behind", OEE "61.5%" with "−0.8 pts", factor bars "A 90% P 70% Q 97%", operators "Burak Çelik"
- timeline segment of 2 h in an 8 h shift → 25% wide; `unplanned_stop` with `reasonId: null` striped; now marker at the server clock
- unplanned stop row → alert tint

### boundaries
- 8 or fewer work centers → no "View all" link

### edge cases
- [HIGH] rows request failed → rows keep their Q1 state, columns say could not load with Try again; cards stay
- `signal` `null` → no dot; `not_receiving` → hollow dot
- no `shift` → bar from the first segment to now

## OpenStops
> target: apps/web/src/features/overview/open-stops.browser.test.tsx
> plan-task: 9

### happy path
- header "1 unplanned · 2 planned"; rows ordered unplanned without reason, overrun planned, planned
- unplanned `run_mode` without reason → "Machine-detected", "No reason yet"
- planned ended 12 min ago → "Overrun by 12 min"; ending in 18 min → "18 min left"
- no open stop → "No open stops"; no action buttons in any row

## OverviewPage
> target: apps/web/src/features/overview/overview-page.browser.test.tsx
> plan-task: 9 (the production request is added by 10)

### happy path
- Viewer → requests: Q1 `include=state,stops` (no ids), Q2 the 8 most urgent ids sorted with `include=shift,job,production,operators,oee,oeePrevious,timeline,signal`, `/monitoring/plant`, `/monitoring/production?range=currentShift`; no other monitoring request

### authorization
- [CRITICAL] no `readPlantMetrics` → no plant or production request, no cards, no chart
- user with no work center → "No work centers are assigned to you" where the rows are

## RefreshAfterAnswer
> target: packages/frontend/src/core/refresh-after-answer.test.ts
> plan-task: 10

### happy path
- answer at t → refetch at t + 60 s with `cancelRefetch: false`

### edge cases
- [HIGH] after an error → no refetch
- [HIGH] document hidden at t + 60 s → refetch when it becomes visible
- disabled → no refetch

## ProductionChart
> target: apps/web/src/features/overview/production-chart.browser.test.tsx
> plan-task: 10

### happy path
- shift answer (good 10,620, plan 11,280, `planAtEnd` 19,200, `forecastAtEnd` 18,077, scrap 515) → "10,620", "−515 scrap", "11,280", "−660 units", "94.1% of plan", "18,077", "1,123 units below target"
- Today clicked → `onRangeChange('today')`; page asks `range=today` and no other monitoring path
- one series → no unit picker; two → picker defaulting to the larger `planMinutes`; a choice is remembered on the device
- 7 and 30 days → "as of HH:MM" and Refresh; Refresh refetches without cancelling

### edge cases
- [HIGH] 30 days loading → "Long ranges take longer to compute." and an advancing counter
- [HIGH] 503 `monitoring.section_unavailable` → its message and Try again; exactly one request
- `range: null` → "No shift is running now"
- no series → "Nothing produced or planned in this range"
- `forecastAtEnd: null` → no forecast block or segment

## ChartMeasure
> target: apps/web/src/features/overview/chart-measure.browser.test.tsx
> plan-task: 10

### happy path
- six series of 30 points → canvas element present and ECharts `finished` fired; times logged

## E2E.Overview
> target: apps/ui-e2e/src/web-overview.spec.ts
> plan-task: 11

### happy path
- `/` as `monitor` → heading "Overview", OEE or no-context card, work centers card, chart, 8 rows, "View all 10 work centers on Live floor"
- job order started through the API → its code in its row without a reload
- unplanned stop opened on a running work center → first row "Unplanned stop", open stops row "No reason yet" within 5 s; closed → open stop gone
- chart switched to Today → `/monitoring/production?range=today` and no other monitoring path

### edge cases
- [HIGH] 10 events in a burst → `/monitoring/work-centers` requests carry `workCenterIds` and a cheap include only, at most `2 + ceil(burstMs / 2000)` per group; no whole-list request after load

### authorization
- [CRITICAL] Viewer with no work center → plant cards shown, "No work centers are assigned to you"

## E2E.LiveFloor
> target: apps/ui-e2e/src/web-live-floor.spec.ts
> plan-task: 11

### happy path
- 10 tiles in code order
- Idle chip → only idle tiles, `?state=idle` in the URL; reload keeps it
- job order started through the API → tile Running with the job code without a reload

### edge cases
- [HIGH] after load, requests carry `workCenterIds` (patches) until the timer's whole-list read

## E2E.StartPage
> target: apps/ui-e2e/src/web-auth.spec.ts
> plan-task: 6

### happy path
- admin signs in at `/` → stays on `/` with the heading "Overview"; reload keeps it; `/users` still opens Users
