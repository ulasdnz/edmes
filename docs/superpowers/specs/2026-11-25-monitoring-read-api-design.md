# Monitoring Read API — Design

**Date:** 2026-11-25, revised 2026-11-27 for the Overview the owner changed that day.
**Status:** Proposed, awaiting owner review.
**Related:** `2026-11-25-dual-frontend-architecture-design.md` (backend change B12). Design reference: the "Edmes Web App" canvas, boards Overview (`Main`), Live floor, Wall display and OEE analysis, as read on 2026-11-27.

## 1. Problem

What the screens show:

- **Overview.**
  - Cards, always for the current shift: plant OEE and its three factors, each beside the previous shift's value; the OEE of each hour of the shift; the biggest loss; the work centers by state, with the planned stops that overran.
  - A production chart: cumulative good output against plan. Its range is Current shift, Today or 7 days. It shows produced, plan to now, the gap, and for the shift the target and the forecast at the current pace.
  - A table of at most 8 work centers, most urgent first. Each row has the state and its duration, a machine-data dot, a shift timeline, the job order and product, produced against target with a pace mark, the shift OEE with its change against the previous shift and the three factors, and the operators.
  - The open stops.
- **Live floor and wall display.** Every work center as a tile:
  - state and duration (the wall adds the stop reason);
  - job order and product;
  - produced since the job started, against the target;
  - produced this shift, or the speed;
  - shift OEE and operators;
  - the last job's end when idle;
  - and the counts by state.
- **OEE analysis.** One physical or virtual work center, for Current shift, Today or Yesterday: OEE and its factors with their parts, the time breakdown, the OEE of each hour, the calculation notes.

What the code does now:

| Fact | Source |
|---|---|
| A produced or speed summary reads every sample between the earliest and the latest window into memory, per tag, on every call. The cost grows with the length of the window: an 8-hour shift reads 8 hours of samples, 7 days reads 7 days. | `telemetry/src/modules/historian/calculations/counter.calc.ts:132`, `speed.calc.ts:150` |
| One `GET /oee` runs four stages of reads, about a dozen, most of them HTTP calls; telemetry is called once per tag. | `performance/src/modules/oee/oee.service.ts:232-440` |
| Nothing in the OEE module is cached; a virtual work center calculates every contributor. | `performance/src/modules/oee/` |
| OEE takes one work center and a `from`/`to`: no batch form, no named range, no hourly breakdown. | `oee.validators.ts` |
| The gateway serves HTTP/1.1, so a browser runs at most six requests to it at a time, the socket included. | `docker-compose.yml:21-63` |

A Live floor of 400 work centers that refreshes every minute would, today, make 400 OEE requests, each reading its whole shift of samples again. None of this is measured yet; the plan measures it first (section 8).

## 2. Goals and non-goals

Goals:

- A window summary costs the same for one minute and for seven days.
- One request answers one part of a screen for many work centers, and the number of downstream calls does not grow with the number of work centers.
- A work center's current shift is calculated at most once per 30 seconds, however many screens and users ask. Plant figures are composed from those results, never calculated again.
- A screen asks only for what it shows, and an expensive part is never refetched because of an event.
- One failing part does not fail the response. Every value says when it was true.
- The cost of every request is logged, so every gain is a number.

Non-goals:

- Pushing payloads through the realtime gateway. Events stay ID-only (`CLAUDE.md`); a client refetches what the event names.
- A background job that recalculates on a timer (section 5).
- ETag support.
- A new service: the performance service holds the clients and the OEE calculation.
- Reporting over long periods. The 7-day chart is the longest range a screen asks.

## 3. Endpoints

### 3.1 `GET /api/v1/monitoring/work-centers`

| Query | Meaning | Default |
|---|---|---|
| `workCenterIds` | Comma-separated ids. Ids the caller cannot see, and virtual work centers, are left out of the answer. | Every physical work center the caller can see |
| `include` | Comma-separated sections: `state`, `shift`, `job`, `production`, `stops`, `operators`, `oee`, `oeePrevious`, `timeline`, `signal` | `state,job` |

There is no `range`: every section with a period covers the work center's **current shift**. The Overview's cards and table, the Live floor and the wall display all show the current shift; the Overview's range picker belongs to its production chart (section 3.2).

```json
{
  "data": [
    {
      "workCenterId": "665f1c2e9b1e8a0012a4c001",
      "code": "INJ-02",
      "name": "Injection 2",
      "state": { "value": "unplanned_stop", "since": "2026-11-23T07:28:00.000Z", "asOf": "2026-11-23T07:42:11.000Z" },
      "shift": { "shiftId": "665f1c2e9b1e8a0012a4d010", "name": "Morning", "startedAt": "2026-11-23T03:00:00.000Z", "endsAt": "2026-11-23T11:00:00.000Z" },
      "job": { "jobOrderId": "665f1c2e9b1e8a0012a4e120", "code": "JO-1043", "productId": "665f1c2e9b1e8a0012a4b002", "productCode": "P-1002", "productName": "Cap 38 mm blue", "uom": "pcs", "targetQuantity": 20000, "plannedStartAt": "2026-11-23T04:00:00.000Z", "dueAt": "2026-11-23T15:00:00.000Z", "startTime": "2026-11-23T04:10:00.000Z" },
      "production": { "produced": 6290, "good": 6150, "scrap": 120, "adjustments": -20, "expected": 7100, "plannedSeconds": 12480, "jobProduced": 6290, "pace": "behind", "speed": null, "asOf": "2026-11-23T07:42:00.000Z" },
      "stops": {
        "unplanned": { "unplannedStopId": "665f1c2e9b1e8a0012a4f300", "reasonId": null, "reasonName": null, "source": "run_mode", "startAt": "2026-11-23T07:28:00.000Z" },
        "planned": null
      },
      "operators": [{ "operatorId": "665f1c2e9b1e8a0012a4a777", "name": "Burak Çelik", "checkedInAt": "2026-11-23T03:02:00.000Z" }],
      "oee": { "status": "ok", "oee": 0.615, "availability": 0.899, "productivity": 0.703, "quality": 0.974, "asOf": "2026-11-23T07:42:00.000Z" },
      "oeePrevious": { "status": "ok", "oee": 0.623, "availability": 0.91, "productivity": 0.70, "quality": 0.978, "from": "2026-11-22T19:00:00.000Z", "to": "2026-11-23T03:00:00.000Z" },
      "timeline": [{ "kind": "running", "from": "2026-11-23T03:00:00.000Z", "to": "2026-11-23T05:29:00.000Z", "reasonId": null, "jobOrderId": "665f1c2e9b1e8a0012a4e120" }],
      "signal": "receiving",
      "errors": []
    }
  ],
  "meta": {
    "serverTime": "2026-11-23T07:42:11.000Z",
    "shifts": [{ "shiftId": "665f1c2e9b1e8a0012a4d010", "name": "Morning", "startedAt": "2026-11-23T03:00:00.000Z", "endsAt": "2026-11-23T11:00:00.000Z", "workCenterCount": 10 }]
  }
}
```

- A section that was not asked for is absent. A section that was asked for and failed is `null`, with an entry in `errors`. A section with nothing to show (`job` on an idle work center) is `null` with no error.
- Instants are ISO 8601 UTC with `Z`, durations are seconds, quantities and ratios are raw numbers. Formatting belongs to the client.
- `state`: four values, derived as section 4.5 says. `since` follows Decision 6.
- `job`: the running job order with its product's code, name and unit symbol.
- `production`, for the current shift:
  - `good` = `produced − scrap + adjustments`.
  - `expected` = the `idealOutputPerMinute` of the product standard valid for the product and work center, times `plannedSeconds / 60`.
  - `plannedSeconds` = the job order's time inside the shift with planned stops taken out; unplanned stops stay in, so a stopped machine falls behind.
  - `expected` is `null` when no standard is valid. The job order's `targetQuantity` is not a shift target and is not used for it.
  - `jobProduced` is produced since the job order started; it drives "18,400 / 24,000 pcs".
  - `pace` is the row's pace mark (section 9, open question 2). It lives here, not in `job`, because it needs `jobProduced`.
  - `speed` is the latest value of a speed-measured work center's speed tag, `{ value, occurredAt }`, otherwise `null`.
- `stops`:
  - the open unplanned stop: `source` is `run_mode` or `manual`;
  - the active planned stop: `source` is `manual`, `scheduled`, `converted` or `template`, with `startedAt` and `plannedEndAt`.
  - Both carry `reasonName`. The client works out "overrun" and "time left" from `plannedEndAt` and its clock.
- `oee` and `oeePrevious`:
  - the status and the four ratios of the current and of the previous shift;
  - the previous shift is Decision 9;
  - the full result with its diagnostics stays on `GET /oee`.
- `timeline`: the state over the shift from its start to now, as contiguous segments: `kind` is `running`, `unplanned_stop`, `planned_stop` or `idle`. `reasonId: null` on an unplanned segment is the "no reason yet" stripe.
- `signal`: `receiving` when the edge devices of all the work center's bound tags are `online`, `not_receiving` when any is `offline` or `unknown`, `null` without bound tags (Decision 12).
- `meta.shifts`: the distinct current shifts of the answered work centers, with how many work centers run each. The Overview's and Live floor's header line comes from it. Present when the caller has `readSchedules`.

Error codes of a section:

- `monitoring.section_unavailable`: a dependency did not answer;
- `auth.insufficient_permissions`: the caller lacks the section's permission;
- `monitoring.no_context`: the work center has no current shift, for the sections with a period.

| Section | Needs |
|---|---|
| `state`, `stops` | `readUnplannedStops` and `readPlannedStops` |
| `shift` | `readSchedules` |
| `job` | `readJobOrders` |
| `production` | `readJobOrders` and `readProductionAdjustments` |
| `operators` | `readOperators` |
| `oee`, `oeePrevious` | `readOee` |
| `timeline` | `readJobOrders`, `readUnplannedStops` and `readPlannedStops` |
| `signal` | `readEdgeDevices` |

The API does not sort, filter by state or limit: the client orders by urgency and keeps the first 8 (section 6). There is no cap on the number of work centers (Decision 7).

### 3.2 `GET /api/v1/monitoring/production`

The Overview's production chart, for the visible physical work centers (or `workCenterIds`).

| Query | Meaning |
|---|---|
| `range` | `currentShift`, `today` or `last7Days` (required) |
| `workCenterIds` | Optional, as in 3.1 |

```json
{
  "data": {
    "range": { "name": "currentShift", "from": "2026-11-23T03:00:00.000Z", "to": "2026-11-23T07:42:00.000Z", "end": "2026-11-23T11:00:00.000Z" },
    "interval": "1h",
    "unit": { "kind": "quantity", "uom": "pcs" },
    "buckets": [{ "from": "2026-11-23T03:00:00.000Z", "to": "2026-11-23T04:00:00.000Z", "good": 2140, "plan": 2400 }],
    "totals": { "good": 10620, "planToNow": 11280, "planAtEnd": 19200, "forecastAtEnd": 18080 },
    "workCentersWithoutStandard": [],
    "asOf": "2026-11-23T07:42:00.000Z"
  }
}
```

- Each bucket's `good` is produced − scrap + adjustments in it, and its `plan` is `expected` in it (3.1's rule, cut at the bucket's edges).
- Ranges and buckets:
  - `currentShift`: each work center counts inside its own current shift. The chart runs from the earliest start to the latest end of those shifts, in plant-local clock hours clipped to that span.
  - `today`: plant midnight to now, hourly.
  - `last7Days`: the six previous plant days and today, daily.
- `planAtEnd` and `forecastAtEnd` are given for `currentShift` only (Decision 10); for the others they are `null`.
  - `planAtEnd` = `planToNow` plus, for each running job order, its standard rate times its planned seconds from now to its work center's shift end, minus the planned stops already on record in that time.
  - `forecastAtEnd` = `planAtEnd × good ÷ planToNow`. The canvas's own numbers follow this rule: 10,620 / 11,280 × 19,200 ≈ 18,080.
- `unit`:
  - When every counted work center's product has the same unit, values are quantities.
  - Otherwise they are standard minutes (`good ÷ idealOutputPerMinute`; plan = planned minutes), which the screen shows as a percentage of the plan (Decision 11).
  - Work centers without a valid standard are left out of both lines and listed in `workCentersWithoutStandard`.
- Permission: `readJobOrders` and `readProductionAdjustments`.

### 3.3 `GET /api/v1/monitoring/plant-oee`

The Overview's OEE card: plant OEE over the **physical work centers the caller can see**, the same set as the table and the chart. No virtual work center takes part (owner, 2026-11-27: the manufacturer wants the real value produced in the factory, and a virtual work center would count its contributors a second time).

- The answer is `{ data: { current, hourly, previous, workCenterCount } }`:
  - `current`: the status, the four ratios and `asOf`, over the work centers that have a current shift, each inside its own shift;
  - `hourly`: the same per plant-local hour, the last one partial;
  - `previous`: the same over each work center's previous shift, or `null`;
  - `workCenterCount`: how many work centers were composed.
  - When no visible work center has a current shift, `current.status` is `no_context`.
- **How the work centers are composed:** section 9, open question 1. The composition reads the work centers' passes that 3.1 already calculates and calculates nothing else.
- The biggest loss is the lowest factor; the client picks it.
- Permission: `readOee`.
- The canvas card's "Not available yet / Create virtual work center" state no longer applies. The card shows `no_context` instead.

### 3.4 `GET /api/v1/oee` and `GET /api/v1/oee/series`

- `GET /oee` keeps its contract. It accepts `range` = `currentShift`, `previousShift`, `today` or `yesterday` in place of `from`/`to`; exactly one of the two forms is valid.
- `GET /oee/series?workCenterId&range=currentShift|today|yesterday` returns the total and one result per plant-local hour (at most 24, 25 on a day the clocks go back), the last one partial. The OEE analysis screen uses it.
- Both take physical and virtual work centers. A virtual work center's `currentShift` and `previousShift` are each contributor's own (Decision 14).

## 4. How a request is computed

### 4.1 Window summaries in constant time (telemetry)

- **Counter.** The produced quantity of a window depends only on three things in `computeWindow`: the first sample in `(from, to]`, the last sample in it, and the reset samples inside it. They are read by index:
  - the first and the last sample through `occurredAt`;
  - the resets through a partial index on `occurredAt` where `reset: true`;
  - the baseline only when the first sample has no `prevValue`.
  - The result is identical to today's; the test compares both implementations on generated sample streams.
- **Speed.** Ingestion stores two more fields on every speed sample, from the predecessor cache it already keeps:
  - `cumArea`: the integral of value over time from the tag's first stored sample, step-wise as `speed.calc.ts` integrates;
  - `seq`: the sample's number.
  - A window's `valueArea` is `A(to) − A(from)`, where `A(t) = s.cumArea + s.value × (t − s.occurredAt)` for the last sample `s` at or before `t`.
  - Its `sampleCount` is the difference of `seq`.
  - Out-of-order samples are already rejected (`telemetry/src/modules/ingestion/ingestion.pipeline.ts:234`), so the chain these fields rely on is always in time order.
- **Many tags, one call.** `POST /internal/v1/historian/summaries:batch` takes many tags, each with produced or speed windows, the latest value, and the edge device status. Windows may overlap, because each is computed on its own.

### 4.2 Load once, compute in memory (performance)

The OEE calculation is split into two steps.

- **Load** runs once per request for every work center that needs it, each with its own period, and fetches:
  - the snapshots (cached), the policy and the reasons (cached);
  - the job windows (one batch call);
  - the standards (one batch call);
  - the stops (one query per collection);
  - the scrap entries and adjustments (one batch call);
  - the telemetry (one batch call).
- **Compute** is a pure function. From that context it produces availability, productivity, quality, the production figures, the timeline and the buckets.

### 4.3 One pass per work center and period, shared

A **pass** is one work center, one period and its buckets.

- Its result is stored in four parts, so that a reader fetches only what it shows:
  - `summary`: the OEE ratios and the production figures;
  - `timeline`;
  - `buckets`;
  - `detail`: the full public OEE result.
- A request reads all the keys it needs at once and computes only the missing ones, all together in one load. When a pass for a key is already running, the request waits for it instead of starting another.
- The current-shift pass serves:
  - the rows (`summary`, `timeline`);
  - `plant-oee` (`summary`, `buckets`);
  - the chart for `currentShift` (`buckets`);
  - OEE analysis for the current shift (`detail`, `buckets`).
- For a 400-machine plant this is one load per 30 seconds while anyone is looking, whatever the number of viewers.

### 4.4 Cheap live sections

- `state`, `job`, `stops`, `operators` and `signal` are batched indexed reads and are not cached. They must be current right after the event that changed them.
- "The latest stop end" and "the last job end" of each work center come from one aggregation per collection. Its `$sort` matches an index and its `$group` takes `$first`, so MongoDB answers with a `DISTINCT_SCAN`: one index seek per work center, however long the history.
  - For it, job orders, unplanned stops and planned stops each gain a partial index `{ workCenterId: 1, <end field>: -1 }` over the ended records (`endTime`, `endAt`, `actualEndAt`).
  - A planned stop's own start index cannot serve this, because planned stops on record for the future sort after the last ended one.

### 4.5 State

- **Order.** An active planned stop → `planned_stop`; else an open unplanned stop → `unplanned_stop`; else a running job order → `running`; else `idle`. Four states, no fifth.
- The stops decide first. When production does not answer, a work center with an open stop still shows it. Only a work center with no open stop and a failed job read gets `state: null` with `monitoring.section_unavailable`.
- `idle` means no job order has been started on the work center. There is no "offline / no data" state (owner, 2026-11-25).
- A planned and an unplanned stop are not meant to be open together (owner, 2026-11-25). If records do overlap, the planned stop wins, as the OEE interval normalizer decides.

## 5. Caching

| Data | Lifetime | Invalidated by |
|---|---|---|
| Work center snapshots and tag bindings, reasons, policy, user names | 5 minutes | `work_center.*`, `reason.*`, `policy.updated`, `user.updated` |
| Current and previous shift of a work center | Until the current shift ends, at most 5 minutes | `work_center.schedule.changed`, `work_center.shift.*` |
| State, job, stops, operators, signal | Not cached | — |
| A pass over a live period (current shift, today, last 7 days) | 30 seconds | Expiry |
| A pass over a closed period (previous shift, yesterday, a past `from`/`to`) | 60 seconds | Expiry |

- **OEE is calculated on demand, not on a timer.** An idle floor costs nothing. Ten screens asking at once cost one pass per work center.
- For a live period, `to` is "now" rounded down to the 30-second boundary, so every viewer in that window shares one key.
- The keys are `pass:v1:{workCenterId}:{variant}:{interval}:{fromIso}:{toIso}:{part}`, under the service's Redis prefix. The current shift, today and yesterday always use hourly buckets, so `GET /oee`, the series, the monitoring sections and the chart share one key per work center. The `v1` segment means a change in the calculation never reads old entries.
- If the measurement shows that the first request after a 30-second boundary waits too long at 400 work centers, serving the previous value while the next is calculated is the next step. It is not built before the numbers ask for it.

## 6. How the screens use it

**Overview: four requests on load**, besides the socket:

1. `monitoring/work-centers?include=state,stops`, for every work center. From it the client takes the counts by state, the overrun stops, the urgency order, the open stops table and the header line.
2. `monitoring/work-centers?workCenterIds=<the 8 most urgent>&include=job,production,oee,oeePrevious,timeline,operators,signal`.
3. `monitoring/plant-oee`.
4. `monitoring/production?range=currentShift`. Switching the range refetches only this request.

How it stays current:

- **An event for work center X:** request 1 again for X alone. If the 8 most urgent change, request 2 for the newcomers only.
- **A 60-second timer while the tab is visible:** requests 2, 3 and 4.
- **Counters and speeds between two polls:** `tag.value.recorded` on the socket; no request.

**Live floor and wall display.** One request for every tile: `include=state,job,production,oee,operators`, and `stops` on the wall display for the reason. The same event rule and timer apply.

**OEE analysis.** `GET /oee/series` gives the total and the hours in one request.

## 7. Observability

- Every monitoring request logs one line, `event: 'monitoring.read'`, with:
  - the endpoint and the sections;
  - the number of work centers;
  - the downstream calls;
  - the cache hits and misses;
  - the passes computed;
  - each section's duration.
- Each load logs `event: 'oee.loaded'` with its stage durations and the number of work centers.
- Telemetry's batch route logs `event: 'historian.summary_batch'` with the number of tags, the number of windows and the documents it read.

## 8. Acceptance: measured, not assumed

The plan's first task records today's cost. It seeds 10, 50 and 400 work centers with a shift of realistic stops and job orders, and tags with one million samples each.

The plan must then show, on the same data:

| Check | Expectation |
|---|---|
| Documents read by one window summary | Independent of the window's length: at most 4 per window, plus one per counter reset inside it, from the profiler |
| Produced and speed results | Identical to today's implementation on generated sample streams |
| Ingestion | The capacity test's current result still holds with the two new speed fields |
| Downstream calls of each monitoring endpoint | The same for 1, 10 and 50 work centers; at 400 only the chunks of the internal batches are added |
| Passes when 10 clients ask for the same 10 work centers within 30 seconds | 10, not 100 |
| Passes while nobody asks | 0 |
| A dependency of one section stopped | HTTP 200; that section `null` with its error; the others present |
| Latest stop end and last job end per work center | A `DISTINCT_SCAN`; documents examined no more than the number of work centers |

Duration budgets are set from the recorded numbers, not invented here.

## 9. Decisions and open questions

Settled by the owner:

- **2026-11-25:**
  - no offline state;
  - planned and unplanned stops do not overlap;
  - "plan" means the quantity expected from the product standard, and the chart line keeps the name "Plan";
  - there is no OEE target.
- **2026-11-27:**
  - no cap on the number of work centers;
  - virtual work centers take no part in anything the Overview, the Live floor or the wall display shows: not in the rows, the counts, the production chart or plant OEE (a virtual work center would count its contributors twice);
  - OEE analysis ranges are Current shift, Today and Yesterday;
  - the Overview's cards are always the current shift, and only the production chart has a range (Current shift, Today, 7 days);
  - no "Downtime by reason" card.

Proposed in this document, for the owner to confirm:

1. Batch internal reads in production, work-center, user-service and telemetry.
2. Operator names are resolved server-side, through a cached user-service batch read.
3. The ranges as section 3 lists them, plus `previousShift` for the "vs previous shift" values.
4. The product name, code and unit are joined in production's batch job read.
5. Fields the canvas needs:
   - `jobProduced`;
   - `reasonName` on both stops;
   - `plannedEndAt` and `source` on the planned stop;
   - `plannedStartAt` and `dueAt` on the job;
   - the latest `speed`.
6. `state.since`:
   - `planned_stop`: the planned stop's start;
   - `unplanned_stop`: its start;
   - `running`: the later of the job's start and the end of the last stop after it;
   - `idle`: the end of the last job order (the Live floor's "Last job ended 09:54"), or `null` when there was none.
7. No cap; the internal batches split long lists into chunks, so the caller never meets a limit.
8. Virtual work centers are answered only by `GET /oee` and `GET /oee/series`, for the OEE analysis screen, where the user picks one.
9. **The previous shift** of a work center is the latest occurrence of its schedule that ended at or before its current shift started, or before now when no shift runs. It is found by walking back through its calendars, as far back as they go.
10. **Target and forecast** on the chart: for `currentShift` only, as 3.2 defines them. The canvas draws them only for the shift ("END-OF-SHIFT FORECAST").
11. **Mixed units** on the chart: standard minutes, shown as a percentage of the plan. This is the spec's earlier rule ("the figure becomes a percentage") in a form that keeps the cumulative chart's shape.
12. **The machine-data dot** comes from the stored edge device status of the work center's bound tags: receiving only when all of those devices are online. There is no time threshold.
13. **Urgency order and the first 8** are worked out by the client, from request 1 of section 6, in the canvas's order:
    - unplanned stop without a reason;
    - unplanned stop;
    - overrun planned stop;
    - planned stop;
    - running;
    - idle;
    - ties by code.
14. **A virtual work center's current and previous shift** on the OEE analysis screen is each contributor's own.
15. **Buckets** are plant-local clock hours (days for `last7Days`), clipped to the period's edges.

Open, for the owner:

1. **How plant OEE composes the physical work centers.** Either each factor is weighted by time (availability = total run time ÷ total planned time across the work centers, and the other two the same way), so a large line counts more than a small machine; or every work center counts equally (the plain mean of their values).
2. **The pace mark** ("On pace for the due time", "Behind pace for the due time", "Not started"). Proposed:
   - "Not started" when the job has produced nothing yet;
   - otherwise compare the time it would finish at its average rate since it started (`jobProduced` over the time since `startTime`) with `dueAt`;
   - no mark when the job has no `dueAt`.

## 10. Testing

- Telemetry:
  - the new counter and speed summaries against the current implementations as the oracle, on generated streams with resets, gaps, missing baselines and windows on sample boundaries;
  - `explain` shows the documents read per window;
  - the capacity test runs with the new fields.
- Unit tests against a real MongoDB (testcontainers) for each loader and for the pure compute: the derivation of `state`, the timeline, the buckets, and the `null`-with-error path.
- Contract tests for every new internal route, beside the existing `__contract__` tests.
- The cache with real Redis:
  - concurrent requests compute once;
  - a request after expiry computes again;
  - a request that needs keys a running pass is computing waits for it.
- End-to-end in `e2e/` with the real services: the checks of section 8, the visibility rule and the per-section permissions.
