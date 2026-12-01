# Monitoring Screens (Overview, Live floor) — Design

**Date:** 2026-12-01
**Status:** Accepted 2026-12-01 by the controller session for the owner (section 4)
**Related:** `2026-11-25-monitoring-read-api-design.md` (the API, section 6 "How the screens use it"), `2026-11-25-dual-frontend-architecture-design.md` (sections 7–9), ulasdnz/edmes#14 (client timeouts and the long-chart requirements). Visual reference: the "Edmes Web App" canvas, boards Overview (`Main.dc.html`) and Live floor (`LiveFloor.dc.html`), read on 2026-12-01.

## 1. Intent

The owner opened the running app on 2026-12-01 and found only Users and Profile. The monitoring read API is merged; nothing calls it. This design puts the two screens a shift supervisor watches into the web app:

- **Overview**, the start page: plant OEE and its factors against the previous shift, the work centers by state, the production chart against plan, the 8 work centers that need attention most, and the open stops.
- **Live floor**: every work center assigned to the user as a tile, filterable by state.

Criterion (owner): keep only what a user acts on or decides from; screens are fast; never refetch everything on each realtime event; where the canvas conflicts with the API or the owner's decisions, the decisions win.

## 2. Goals, non-goals, anti-goals

Goals:

- Both screens against the real API, updated by themselves: state changes within seconds of the event, figures on a 60 s timer.
- One request per screen part, never one per work center; an event costs a request for the work centers it names, never the whole list.
- Each part loads, fails and retries on its own; figures never show 0 while loading.
- English and Turkish.

Non-goals (later features): the wall display, OEE analysis, work center detail, the stop dialogs (assign a reason, close a stop), live counters between polls (`tag.value.recorded`: the monitoring API returns no tag ids or multipliers to map them), Timeline and Trends.

Anti-goals: a screen that recomputes the plant on every event; a long chart that blocks the page or restarts itself; a figure from one job order shown against another's target; a dead link to a screen that does not exist.

## 3. Decisions taken from the spec and the owner

- Overview at `/`; Live floor at `/live-floor`; a sidebar group "Monitoring" with both, first in the menu.
- Plant parts (OEE card, work centers by state, the chart, the header's shift line) need `readPlantMetrics` and cover the whole plant. Rows, open stops and tiles cover the user's work centers, each section behind its own permission (API spec 3.1). A section the user may not read is not requested and its block or column is not drawn.
- The Overview opens for a user holding `readPlantMetrics` or any section permission; `/` otherwise redirects to the first permitted menu item (architecture spec 7).
- Four states with tone and shape (`StatePill`); no offline state; no OEE target; no "Behind plan"; no comparison with the previous shift on the chart; urgency order and the first 8 as API spec Decision 13; the biggest loss is the lowest factor; the chart's unit picker shows only for more than one unit, defaults to the largest `planMinutes`, is remembered on the device; the header lists every unit's totals.
- Charts with axes are drawn by ECharts (owner, 2026-11-25), loaded only with the chart. Ring gauges, bars and timeline lanes are CSS/SVG.
- Motion: the "live tip" only (a pulse at the leading end), only while the connection is live, off under `prefers-reduced-motion`.

## 4. Open points settled for this design

Answered by the controller for the owner on 2026-12-01:

1. The open stops table ships read-only. The Stops screens (reason picker, assign and close dialogs) are the named follow-up: those buttons are what a supervisor acts on.
2. No links to screens that do not exist yet (work center detail, OEE analysis, wall display): a dead link is worse than none.
3. The Overview's table has no state chips; filtering lives on the Live floor, in the URL.
4. The chart refreshes 60 s after its previous answer for `currentShift` and `today`, never overlapping. `last7Days` and `last30Days` load when picked, show "as of HH:MM", and have a small Refresh button (a user asking explicitly is cheap, and they want it after fixing a stop); no timer until the closed-period store lands.
5. When an event starts a different job order on a work center (`job.jobOrderId` changes to another order), that one work center's `production` and `oee` are read again, and a skeleton stands in for them until that read answers. The read waits for the next 30-second boundary of the server clock (plus one second): a live pass is keyed to "now" floored to 30 s (`performance/src/modules/monitoring/range.ts`, `FLOOR_MS`), so a read in the same 30-second window returns the pass cached before the start, with the previous job's count, and a fresh pass in that window has no `jobProduced` for a job that started after its `to` (`oee.compute.ts`, `runningBeforeTo`). The skeleton therefore lasts at most about 31 s plus the read. A job that ends without a successor needs no read: the tile then shows no job figures.
6. The speed's unit exists: telemetry's tag type has `unit`. The summaries batch already loads every tag it answers, so it adds the unit of the tag's type to `latest` with one more `find` over the distinct tag types; performance passes it on as `production.speed.unit` (`string | null`). The tile shows "Speed 12.4 m/min"; a tag type without a unit shows the number alone. Count-based tiles show "Produced this shift" (`production.produced`).

Follow-ups to name in the PR: the Stops screens' actions (point 1); live counters between polls (`tag.value.recorded`), which need each work center's tag ids and multipliers that the monitoring API does not return.

## 5. Approaches

**A. Follow API spec section 6 with section-level patches (chosen).** The cheap live sections (`state`, `stops`, `job`, `operators`, `signal`, `shift`) of the work centers an event names are read again and merged into the lists on screen; the pass sections (`production`, `oee`, `oeePrevious`, `timeline`) come only from the 60 s timer. One small request per event window, the lists never refetched whole by an event.

**B. Invalidate the whole list on every event** (the existing invalidation map). Rejected: an event at a 400-work-center plant would reread 400 work centers, against the owner's rule and the spec.

**C. One query per work center.** Rejected for the Live floor (400 queries and, without batching, 400 requests); the Overview's rows would need a batching fetcher to stay at one request. A buys the same with one list per part.

## 6. Data flow

### 6.1 Requests

Overview (API spec 6, unchanged in substance):

| # | Request | Refreshed by |
|---|---|---|
| Q1 | `monitoring/work-centers?include=state,stops` (all of the user's work centers) | events (patch) and reconnect |
| Q2 | `monitoring/work-centers?workCenterIds=<the 8 most urgent>&include=shift,job,production,oee,oeePrevious,timeline,operators,signal` | 60 s timer; events patch `shift,job,operators,signal` |
| Q3 | `monitoring/plant` | events (throttled refetch) and 60 s timer |
| Q4 | `monitoring/production?range=<range>` | per section 4, point 4 |

Live floor: one list `monitoring/work-centers?include=state,job,production,oee,operators` (sections filtered by permission), 60 s timer, events patch `state,job,operators`. The header's shift line comes from `meta.shifts` (present for `readSchedules`, whatever the sections).

Q2's key is the set of the 8 ids, sorted. When the set changes, the new key's first fetch reads only the newcomers and reuses the entries of the ids it already has from the previous set; its timer refresh reads all 8 (API spec 6: "request 2 for the newcomers only").

### 6.2 Event patches

One patcher, installed by `createAppCore` beside the invalidation map, for every active `GET /monitoring/work-centers` query:

- It listens to the events that carry a `workCenterId` and change a cheap section: `job_order.*`, `unplanned_stop.*`, `planned_stop.*`, `work_center.operator.checked_in|checked_out`. The screens join the entity rooms `job_order`, `unplanned_stop`, `planned_stop` and `work_center` (the gateway delivers only what the user may see).
- Each query's patch sections are its `include` ∩ {`state`, `stops`, `job`, `operators`, `signal`, `shift`}; a query with none is not patched.
- Ids are collected per query group (same patch sections): the first event reads at once, later ones within 2 s collapse into one read at the end of the window (the realtime client's rule 3).
- A read waits until no query of its group is fetching, so a full answer that started before the event cannot overwrite the newer patch.
- The answer's sections replace the entry's; an id the answer leaves out (no longer visible, archived) is removed from the list.
- When `job.jobOrderId` changes to another order, the entry's `production` and `oee` are dropped and that work center alone is read again for them at the next 30-second boundary (section 4, point 5); the answer is merged as a patch.

`/monitoring/plant` is refetched on the same events through the invalidation map (throttled per query, never aborting a running fetch).

### 6.3 Timers and long reads

- The 60 s timer runs only while the tab is visible (TanStack `refetchInterval`, not in the background) for Q2, Q3 and the Live floor list; it never aborts a read in flight.
- The chart's refresh-after-answer timer is a hook on `dataUpdatedAt`; `last7Days`/`last30Days` use `staleTime: Infinity` so window focus does not reload them, and their Refresh button refetches without cancelling a read in flight.
- Reconnect refetches only event-driven queries (`meta.realtime !== false`) and never cancels a read in flight. Today `invalidateQueries({ type: 'active' })` restarts a running 30-day chart.
- The chart's loading state shows an elapsed counter, and for 7 and 30 days a note that long ranges take longer to compute. Switching range or leaving cancels the request (the query's signal is consumed). A timeout is shown with a Try again button; it is not retried automatically (#14).

## 7. Screens

### 7.1 Overview

Top to bottom, as the canvas draws it, less what section 4 removes:

1. Header: "Overview"; the shift line from Q3 `shifts` (one shift: name, start–end, date, time to shift end; several: each name with its times); the date only without `readPlantMetrics`.
2. A banner while the realtime connection is not live: since when, values frozen, "Retry now" (`realtime.retryNow()`).
3. Cards (Q3): the OEE card (plant OEE, bar with live tip, previous shift with change in points, biggest loss, "Updated HH:MM"), Availability, Productivity and Quality rings with their change against the previous shift; `no_context` replaces the four with one card explaining it is not 0%. The work centers card: running of total, the state bar, the four counts, the overrunning planned stops. A part answered `null` shows "could not load" with Retry; work centers left out (`errors[].workCenterIds`) are named as a count.
4. Production chart (Q4): range picker (Current shift, Today, 7 days, 30 days, in the URL as `range`), unit picker, the totals (produced with scrap, plan to now, against plan, end-of-shift forecast for the current shift), the chart (cumulative for the shift and today with the now line, the plan to the end and the dashed forecast; per shift or per day for 7 and 30 days).
5. Work centers: at most 8 rows from Q1's urgency order, each with state shape, name, machine-data dot, code, state duration, the shift timeline bar with the now marker, job order and product, produced since start / target with the pace pill, shift OEE with its change and the three factor bars, operators. "Showing 8 of N, stops first" and "View all N work centers on Live floor". The bar's legend.
6. Open stops (Q1): every open unplanned and planned stop of the user's work centers, most urgent first: work center, type, reason or "No reason yet", source, started, elapsed (ticking), planned end with "Overrun by" or "left".

### 7.2 Live floor

Header ("Live floor", the count, the shift line, "shift OEE updated HH:MM"), the state chips with counts (`?state=` in the URL), and the grid of tiles ordered by code so they keep their place. A tile: a state band with pill and duration; name and code; job order and product, or "No job running" with the last job's end; produced since start / target with percent; "Produced this shift" or "Speed"; "Shift OEE" or "No context"; operators. An empty list says no work center is assigned to the user.

### 7.3 Shared pieces

Durations tick from `state.since` on the server clock in leaf components on one shared 1 s ticker, so a 400-tile floor re-renders text nodes, not tiles. Numbers and times are formatted in the plant timezone and the user's language.

## 8. Code layout

- Backend, for the speed's unit: telemetry `summaries:batch` answers `latest.unit` (the tag type's `unit` or `null`); performance carries it to `production.speed.unit`; both OpenAPI documents, the internal contract test and the generated client types follow.
- `packages/frontend/src/data/performance/monitoring.ts`: types from the generated contract, sections from permissions, query options for the three endpoints, the patcher.
- `packages/frontend/src/domain/monitoring.ts`: urgency rank and the first 8, overrun, biggest loss, change in points, cumulative buckets, default unit.
- `packages/frontend/src/realtime/`: reconnect refetch change; the invalidation map gains `/monitoring/plant` for the three entities.
- `apps/web/src/features/overview/` and `apps/web/src/features/live-floor/`; routes `_app/index.tsx` (Overview or redirect) and `_app/live-floor.tsx`; navigation with "any of" permissions.
- ECharts (`echarts` 6, modular: line chart, grid, tooltip, mark line, canvas renderer) in `apps/web`, imported only by the chart component, which is lazy.

## 9. Testing

- Node unit tests (Vitest): the domain rules with exact values; sections from permissions; the patcher against a real `node:http` server and a real Socket.io server (as the realtime client's tests); the reconnect change.
- Browser component tests (Vitest browser, Chromium): each part's states (loading, empty, error, no context, permission) with the app's own core and its `serveApi` answers, as the users page is tested.
- UI end-to-end (Playwright, `apps/ui-e2e`) against the Compose stack, with a user assigned only to work centers the seed creates: `/` opens the Overview; a stop opened through the API moves its work center to the top and into the open stops without a reload; closing it returns it; a job order started elsewhere shows on its tile; the state chips filter; a burst of events costs a few small reads, not a list reread; the chart's range switch asks only the chart; a user without `readPlantMetrics` sees no plant parts.
- ECharts: one measured render of six series in Chromium before building on it (architecture spec 4), recorded in the plan.

## 10. Calls made for the builder

- **Plant parts and events.** The gateway sends an event only to users who can see its work center, and every user, admins included, sees only their own work centers. So the plant parts (state counts, overrun count, plant OEE) follow events within seconds for the viewer's work centers and on the 60 s timer for the rest. Accepted as the API spec designed it; each plant card shows its "Updated HH:MM". A plant-wide event room is a backend change outside this design.
- **ECharts measurement.** Before the chart is built on it, one Chromium render of the real chart component with six line series of 30 points (the most a range draws: good, plan, plan to the end, forecast, and two units' worth headroom) is timed, together with the lazy chunk's size, and recorded in the plan and the PR. ECharts is the owner's choice; the number is reported, and only a render that visibly delays the page would be brought back to the owner (the fallback would be the canvas's own SVG drawing).
- **Plan to the end and forecast** (`currentShift` only): the API gives totals, not buckets after now. The chart draws the cumulative plan and good output to now, then two straight segments from now to the period's `end`: plan to `planAtEnd` (solid grey, as the canvas's plan line) and good output to `forecastAtEnd` (dashed blue), with "TARGET" and "FORECAST" labels at the right edge. No forecast segment when `forecastAtEnd` is `null`.
- **Unit labels.** The API gives unit symbols (`pcs`, `m`); the unit picker and the header show the symbols. Names would need another read for no decision gained.
- **The canvas** is not in the repository: the plan carries what the builder needs from the Overview and Live floor boards (layout, tokens, copy). Exact spacing, icons inside cards and the tooltip's wording follow the plan and the existing pages.
