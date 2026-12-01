# Test Scenarios: monitoring-read-api

> Generated: 2026-11-28 | Spec: docs/superpowers/specs/2026-11-25-monitoring-read-api-design.md (revised 2026-11-27, 2026-11-28, 2026-12-01) | Plan: docs/superpowers/plans/2026-11-27-monitoring-read-api.md
> Updated 2026-12-01 for Rulings 56–61: new bullets are marked `[Ruling N]`, changed ones `CHANGED (Ruling N)`.
> Status: READY
> Immutable after implementation starts.
>    To change: update this file, then re-run /write-scenario-tests.

Scope: telemetry window summaries and the batch read, the production, work-center and user-service batch reads, the performance service's load/compute/pass cache, `GET /oee` and `GET /oee/series`, the three monitoring endpoints and the acceptance run on the real services. The owner's decisions in spec §9 are settled and are not flagged. Plant times are Europe/Istanbul (UTC+3, no DST) unless a bullet names another zone; 06:00 local is 03:00Z.

---

## RequestMetrics.withRequestMetrics
> target: performance/src/lib/request-metrics.test.ts
> plan-task: 1

### happy path
- `countDownstreamCall('production')` called 3 times inside one run → `result.metrics.downstreamCalls.production` is 3 and `result.result` is the function's own return value
- `countCache(true)` twice and `countCache(false)` once inside a run → `cacheHits` 2, `cacheMisses` 1
- `countPass(10)` inside a run → `passes` 10
- `timeSection('oee', fn)` → returns `fn`'s result and records `sections.oee` as its duration in the run's metrics
- every HTTP attempt of the production, work-center, telemetry and user clients is counted under its target, so a retried call counts each attempt
- the `cacheWrap` / `cacheWrapDedup` wrappers of `performance/src/lib/cache.ts` count a non-null `cacheGet` as a hit and a null one as a miss; `@mes/cache` is unchanged

### edge cases
- [HIGH] two concurrent `withRequestMetrics` runs call `countDownstreamCall('production')` 2 and 5 times across `await`s → they return 2 and 5, never each other's counts
- outside any run, `countDownstreamCall`, `countCache`, `countPass` and `timeSection` do nothing and do not throw; `currentMetrics()` is `undefined`

---

## Monitoring baseline (before)
> target: e2e/src/monitoring/baseline.e2e.test.ts
> plan-task: 1
> 2026-11-29 (final review I5): moved to e2e/src/monitoring/baseline.measure.test.ts, run by `pnpm test:measure`, not by `pnpm test:e2e`

### happy path
- for 10, 50 and 400 seeded work centers, one `GET /oee` for a physical work center and one for the seeded virtual work center → downstream calls and duration are recorded (present, any size)
- for 10, 50 and 400 work centers, one Live floor refresh done per tile as today (`GET /oee`, `GET /unplanned-stops?workCenterId&state=open`, `GET /planned-stops?workCenterId&status=active`, production `GET /job-orders?workCenterIds=X&runtimeState=running`, work-center `GET /work-centers/X/operators`) → downstream calls and duration recorded
- the recorded numbers are written to `e2e/logs/<run>/baseline.json`; the test asserts that they are present, not their size

### edge cases
- `seedFloor` with the default shift (8 h, started 4 h before the test's moment in plant time) → the suite passes at any hour of the day

---

## Window summary measurement (1M samples)
> target: telemetry/scripts/measure-summaries.ts
> plan-task: 1, 13

### happy path
- one counter tag and one speed tag with 1,000,000 samples each (one per second, a reset every 100,000), written through the ingestion pipeline's sample builder → `calculateProducedMulti` and `calculateSpeedAvgMulti` for 1 h, 8 h and 7-day windows at the end of the data print duration and `docsExamined` as JSON
- `pnpm --filter telemetry-service measure:summaries` is the script's entry (`"measure:summaries": "tsx scripts/measure-summaries.ts"`)

### boundaries
- [HIGH] after Tasks 2–3, the documents read per window are independent of its length: at most 4 per window plus one per counter reset inside it, for the 1 h, 8 h and 7-day windows alike (spec §8)

---

## historian.calculateProducedMulti
> target: telemetry/src/modules/historian/calculations/counter.calc.test.ts
> plan-task: 2

### happy path
- 20 seeded random streams of 2,000 counter samples (built through the ingestion sample builder, with resets and gaps), 30 random windows each → the seek-based result equals `__oracle__/counter.oracle.ts` field by field: `value` and `qualityFlags`
- overlapping windows of one tag → each window is computed on its own and equals the oracle's result for that window
- the signature `calculateProducedMulti(tagId, windows)` and the `ProducedMultiResult` shape are unchanged

### constraints
- after `initializeHistorianCollection`, the historian collection has the index `{ occurredAt: 1 }` named `occurredAt_1_reset` with `partialFilterExpression: { reset: true }`

### boundaries
- [HIGH] one stream of 100,000 samples with 3 resets, profiler on (`profileOperations`): a 1-minute window reads at most 4 documents (`docsExamined`)
- [HIGH] the same stream, a window over the whole range → at most 7 documents (4 plus one per reset inside it)
- the reset query's `explain` shows `IXSCAN` on `occurredAt_1_reset`
- a window whose first sample carries a `prevValue` → no baseline read (the last sample at or before `from` is read only when that `prevValue` is `null`)

### edge cases
- [HIGH] a counter reset inside the window → value and `qualityFlags` equal the oracle's (Review Focus 2)
- [HIGH] a window whose `from` or `to` falls exactly on a sample → equal to the oracle, flags included; the window is `(from, to]` (Review Focus 2)
- CHANGED (Ruling 58): [HIGH] a tag with no sample before the window (first sample's `prevValue` null and no baseline) → equal to the oracle, flags included; the window opens from that first sample's own value, so the sample alone counts 0 with `missing_baseline` (Review Focus 2)
- [Ruling 58] a new tag's first report 125,000 rising to 125,600 inside one window → 600, flagged `missing_baseline`, equal to the oracle
- [Ruling 58] the reset stream (10, 40, 90, then 5 and 30) split at its post-drop sample → 80 and 25: the window that starts on that sample adds no peak (the reset add needs `prevTs > from`), and the two never sum above the union window's 110; equal to the oracle
- a window inside a gap in the stream → equal to the oracle

---

## Ingestion speed sample fields (cumArea, seq)
> target: telemetry/src/modules/ingestion/ingestion.pipeline.test.ts
> plan-task: 3

### happy path
- three speed samples, 10 at t0, 20 at t0+1 s, 5 at t0+3 s → `cumArea` 0, 10,000, 50,000 (value × milliseconds) and `seq` 1, 2, 3
- the first stored sample of a tag → `cumArea` 0 and `seq` 1; each next one → `pred.cumArea + pred.value × (occurredAt − pred.occurredAt)` and `pred.seq + 1`

### edge cases
- a sample dropped as `same_value` → does not advance `cumArea` or `seq`; the next stored sample continues from the last stored one
- [HIGH] after a restart, the predecessor cache reloaded from the last stored document → the next sample's `seq` and `cumArea` continue the chain without a gap or a reset
- [HIGH] an out-of-order sample is rejected as today and leaves the chain's `cumArea` and `seq` unchanged

---

## Ingestion capacity with the speed fields
> target: e2e/src/capacity/broker-capacity.capacity.test.ts
> plan-task: 3

### boundaries
- [HIGH] `pnpm test:capacity` with `cumArea` and `seq` stored → the result is no worse than Task 1's "Before" (spec §8: the capacity test's current result still holds)

---

## historian.calculateSpeedAvgMulti
> target: telemetry/src/modules/historian/calculations/speed.calc.test.ts
> plan-task: 3

### happy path
- generated streams with random windows → `valueArea` (within 1e-6 relative), `timeWeightedAverage`, `durationMs` and `sampleCount` equal `__oracle__/speed.oracle.ts`
- a window's `valueArea` is `A(to) − A(from)`, with `A(t) = s.cumArea + s.value × (t − s.occurredAt)` for the last sample `s` at or before `t`
- `sampleCount` is `seq(last sample ≤ to) − seq(last sample < from)`
- the signature and the result shape are unchanged

### boundaries
- [HIGH] on 100,000 samples, any window reads at most 4 documents, whatever its length
- a window starting exactly on a sample → equal to the oracle

### edge cases
- [HIGH] a window before the tag's first sample (`A` is 0 where no sample exists) → equal to the oracle
- [HIGH] a window inside a gap (no sample inside it) → equal to the oracle

---

## POST /internal/v1/historian/summaries:batch (service)
> target: telemetry/src/modules/historian/summaries-batch.service.test.ts
> plan-task: 4

### happy path
- one counter tag with `produced` windows → each window's result equals `calculateProducedMulti` for the same windows
- one speed tag with `speed` windows → equals `calculateSpeedAvgMulti` for the same windows
- `latest: true` → `{ value, occurredAt }` of the tag's last sample (`occurredAt` ends in `Z`); a tag with no sample → `latest: null`
- `device: true` → `{ status }` of the edge device whose `deviceKey` the tag carries (`online`, `offline` or `unknown`)
- windows of one item that overlap → each computed on its own
- the answer is `{ data: Record<tagId, SummaryItem | null> }`, with only the parts the item asked for

### constraints
- an unknown `tagId` → that entry is `null`; the call still answers 200
- [HIGH] `produced` asked of a non-counter tag → that item carries the error `historian.counter_only`; the other items are answered and the call does not fail
- tags and devices are read with one `find` each for the whole batch, whatever the number of items
- each call logs one `historian.summary_batch` line with the number of tags, the number of windows and the documents read

---

## POST /internal/v1/historian/summaries:batch (validators)
> target: telemetry/src/modules/historian/summaries-batch.validators.test.ts
> plan-task: 4

### constraints
- 201 items → 400
- 0 items → 400 (1–200)
- a duplicate `tagId` → 400
- a window with `from ≥ to` → 400
- an item with 501 windows in `produced` or `speed` → 400
- an instant without a trailing `Z` in a window → 400

### boundaries
- 200 items → valid
- a window with `from` equal to `to` → 400
- an item with exactly 500 windows → valid

---

## summaries:batch provider contract
> target: telemetry/src/test/contracts/performance.contract.test.ts
> plan-task: 4

### happy path
- the response performance's `summariesBatch` client parses (produced, speed, latest, device, `null` for an unknown tag) is what the route answers

### authorization
- [CRITICAL] the route exists only on the internal router under `/internal/v1`; the same path under the public `/api/v1` router is not mounted

---

## telemetry.client.summariesBatch
> target: performance/src/lib/internal-api/telemetry.client.test.ts
> plan-task: 4

### happy path
- 450 items → 3 HTTP calls (200, 200, 50) sent in parallel, results merged into one record keyed by `tagId`
- 200 items → 1 call
- every HTTP attempt is counted as a `telemetry` downstream call

---

## POST /internal/v1/work-center-jobs:batch
> target: production/src/modules/internal/work-center-jobs.service.test.ts
> plan-task: 5

### happy path
- work center A with a running job (product with code, name and unit) → `running` has `jobOrderId, code, productId, productCode, productName, uom, targetQuantity, plannedStartAt, dueAt, startTime`, `uom` is the unit's symbol, and `lastEndedAt` is null
- work center B with two ended jobs → `running` null, `lastEndedAt` the later `endTime`
- work center C with no job → `running` null and `lastEndedAt` null
- running jobs come from one `find`; products and units from one `find` each

### constraints
- 201 `workCenterIds` → 400
- duplicate `workCenterIds` → 400
- the index `{ workCenterId: 1, endTime: -1 }` named `workCenterId_1_endTime_-1_ended` exists with `partialFilterExpression: { endTime: { $type: 'date' } }`

### boundaries
- [HIGH] 20 work centers with 5,000 ended jobs each → the last-end read is one aggregation; `explain` shows `DISTINCT_SCAN` on `workCenterId_1_endTime_-1_ended` and `totalDocsExamined` ≤ 20 (never loosened)

---

## Production batch routes contract
> target: production/src/test/contracts/performance.contract.test.ts
> plan-task: 5

### happy path
- `POST /internal/v1/work-center-jobs:batch` answers `{ data: Record<id, { running: RunningJob | null; lastEndedAt: string | null }> }` as performance's `findWorkCenterJobs` parses it
- `POST /internal/v1/job-order-windows:batch` with items `{ workCenterId, from, to }` → `{ data: Record<workCenterId, JobWindowWire[]> }`, each list equal to what the single job-order-windows route answers for the same work center and period
- the windows batch reads all items with a fixed number of queries, whatever the number of items: one `$or` over the ended jobs hinted to `workCenterId_1_endTime_-1_ended` and one `$or` over the running jobs hinted to the running-job index, sent in parallel
  - RESOLVED: two hinted queries instead of one `$or` (reason: on 438,000 jobs the single `$or` let MongoDB scan 70,083 keys to return 32 and kept a plan cached from a small collection; a hint fails loudly instead of degrading)

### constraints
- the windows batch with 201 items or 0 items → 400

### authorization
- [CRITICAL] both routes exist only on the internal router under `/internal/v1`, never on the public router

---

## production.client batch functions
> target: performance/src/lib/internal-api/production.client.test.ts
> plan-task: 5

### happy path
- `findWorkCenterJobs` with 450 ids → 3 calls of at most 200, sent in parallel, results merged
- `findJobWindowsBatch` with 450 items → 3 calls of at most 200, results merged
- `findProductStandardTimelinesBatch` and `findJobOrderRecordsBatch`, when their provider routes have a per-call limit, split longer lists into chunks of that limit

---

## POST /internal/v1/work-centers/shifts:batch
> target: work-center/src/modules/internal/shifts-batch.service.test.ts
> plan-task: 6

### happy path
- a 3-shift calendar (06:00–14:00, 14:00–22:00, 22:00–06:00), `at` 07:42 Istanbul on 23 Nov → `current` `{ shiftId, name, startedAt: 2026-11-23T03:00:00.000Z, endsAt: 2026-11-23T11:00:00.000Z }` and `previous` the 22:00–06:00 occurrence started on 22 Nov (`2026-11-22T19:00:00.000Z` → `2026-11-23T03:00:00.000Z`)
- a date exception that replaces the shift on that date → `current` is the exception's shift
- the answer is `{ data: Record<id, { current, previous }> }` for many work centers in one call

### boundaries
- the previous occurrence ending exactly at `current.startedAt` counts as previous ("ended at or before")
- only the 06:00–14:00 shift, `at` 14:00:05 → `current` null and `previous` that day's 06:00–14:00
- a Monday 07:00 request after a shift-free weekend → `previous` is Friday's last occurrence (walking back day by day)
- a work center whose calendars start today, asked before its first shift → `previous` null

---

## POST /internal/v1/work-centers/shift-occurrences:batch
> target: work-center/src/modules/internal/shifts-batch.service.test.ts
> plan-task: 6

### happy path
- a 3-shift calendar over 16–23 Nov → every occurrence overlapping `[from, to]`, in time order, as `{ shiftId, name, startedAt, endsAt }`
- the night shift that started on 15 Nov at 22:00 and runs into the range → included

### edge cases
- a shift-free exception day inside the range → no occurrence on that day

---

## POST /internal/v1/operators/active:batch
> target: work-center/src/modules/internal/operators-batch.service.test.ts
> plan-task: 6

### happy path
- open check-ins only, as `{ operatorId, checkedInAt }`, newest first per work center
- any number of ids → one query

### constraints
- a closed check-in → not returned

---

## POST /internal/v1/work-centers:batch and GET /internal/v1/work-centers/active-physical
> target: work-center/src/modules/internal/work-centers-batch.service.test.ts
> plan-task: 6

### happy path
- snapshots by ids → `{ data: Record<id, WorkCenterSnapshotWire | null> }` including `name` and `code`
- an archived work center's snapshot → returned
- an unknown id → `null`
- two physical, one archived physical and one virtual work center → `active-physical` answers exactly the two physical, non-archived ids

### boundaries
- `active-physical` is one query, and its `explain` shows an index serving the `type` and status filter (no `COLLSCAN`)

---

## Work-center batch routes contract
> target: work-center/src/test/contracts/internal-consumers.contract.test.ts
> plan-task: 6

### happy path
- `work-centers:batch`, `work-centers/shifts:batch`, `work-centers/active-physical`, `work-centers/shift-occurrences:batch` and `operators/active:batch` answer the shapes performance's clients parse

### constraints
- each batch route with more than 200 ids → 400

### authorization
- [CRITICAL] all five routes exist only on the internal router under `/internal/v1`, never on the public router

---

## performance work-center.client (snapshots, active physical ids)
> target: performance/src/lib/internal-api/work-center.client.test.ts
> plan-task: 6

### happy path
- `getWorkCentersByIds` reads cached snapshots from `wc:{id}` and fetches only the misses in one batch call; each cached for 300 s
- `getActivePhysicalIds` → cached under `wc-ids:v1:active-physical` for 300 s; a second call within 300 s makes no HTTP call
- 450 ids → chunks of at most 200, sent in parallel

---

## performance shift.client (getShifts, getShiftOccurrences)
> target: performance/src/lib/internal-api/shift.client.test.ts
> plan-task: 6

### happy path
- `getShifts(ids, at)` caches each work center under `shift:v1:{id}`; a second call within the lifetime makes no HTTP call
- `getShiftOccurrences(ids, from, to)` → not cached: every call makes one call per chunk
- 450 ids → chunks of at most 200

### boundaries
- a current shift ending in 2 minutes → its `shift:v1:{id}` entry expires at `current.endsAt` (120 s), not after 300 s
- a current shift ending in 3 hours → the entry lives 300 s

---

## performance operators.client (getActiveOperators)
> target: performance/src/lib/internal-api/operators.client.test.ts
> plan-task: 6

### happy path
- `getActiveOperators` with 450 ids → chunks of at most 200, results merged
- the result is not cached: a second call makes the HTTP call again

---

## Shift and work-center id cache invalidation
> target: performance/src/jobs/__contract__/events.contract.test.ts
> plan-task: 6

### edge cases
- [HIGH] `work_center.schedule.changed { workCenterId }` → `shift:v1:{workCenterId}` is deleted; the next `getShifts` for it misses (real Redis)
- [HIGH] `work_center.shift.updated` → every `shift:v1:*` entry is deleted (the event names no work center); the next read misses
- [HIGH] `work_center.shift.deleted` → every `shift:v1:*` entry is deleted
- any `work_center.*` event → `wc-ids:v1:active-physical` is deleted; the next `getActivePhysicalIds` misses

---

## POST /internal/v1/users/names:batch
> target: user/src/modules/user/__tests__/user.routes.test.ts
> plan-task: 7

### happy path
- two users and an unknown id → `{ data: { <id1>: { name, surname }, <id2>: { name, surname }, <unknown>: null } }`

### constraints
- 501 ids → 400; 0 ids → 400

### boundaries
- 500 ids → valid

### authorization
- [CRITICAL] each entry has `name` and `surname` only: no email, no roles, no other user field
- [CRITICAL] the route exists only on the internal router under `/internal/v1`

---

## user.client.getUserNames
> target: performance/src/lib/internal-api/user.client.test.ts
> plan-task: 7

### happy path
- two known ids → `"Name Surname"` for each; an unknown id → `null`
- a second call for the same ids within 300 s → no HTTP call (real Redis, `user-name:v1:{id}`)
- 1,200 uncached ids → 3 calls of at most 500

### edge cases
- [HIGH] `user.updated { userId }` → `user-name:v1:{userId}` is deleted beside the auth-cache deletion; the next call reads that id again and the others stay cached

---

## resolveRange
> target: performance/src/modules/monitoring/range.test.ts
> plan-task: 8

### happy path
- `currentShift` → from `current.startedAt`, to now floored to 30 s, end `current.endsAt`, live
- `previousShift` → `previous.startedAt` to `previous.endsAt`, not live
- `today` at 01:30 Istanbul on 23 Nov → from `2026-11-22T21:00:00.000Z` (the previous day's 21:00Z), end `2026-11-23T21:00:00.000Z`, live
- `yesterday` on 23 Nov → `2026-11-21T21:00:00.000Z` to `2026-11-22T21:00:00.000Z`, not live
- `last7Days` on 23 Nov at 10:42 Istanbul → from `2026-11-16T21:00:00.000Z`, to now floored, end `2026-11-23T21:00:00.000Z`, live
- `last30Days` on 23 Nov → from plant midnight 29 days earlier (`2026-10-24T21:00:00.000Z`), to now floored, end the next midnight, live
- plant midnight follows `PLANT_TIMEZONE` from the validated config

### boundaries
- now 07:42:11 and now 07:42:29 → the same `to` (07:42:00)
- now exactly 07:42:30 → `to` 07:42:30

### constraints
- `currentShift` without a current shift → `null`
- an invalid `PLANT_TIMEZONE` → config validation fails at startup (validated like user-service's)

---

## bucketsOf, shiftBuckets, fixedBuckets
> target: performance/src/modules/monitoring/range.test.ts
> plan-task: 8

### happy path
- `bucketsOf` for 06:30–10:42 with `hour` → 5 buckets: 06:30–07:00, 07:00–08:00, 08:00–09:00, 09:00–10:00, 10:00–10:42 (plant-local clock hours clipped to the range, the last partial)
- `bucketsOf(last7Days, 'day')` → 7 buckets
- CHANGED (Ruling 57): `shiftBuckets` → one bucket per occurrence whatever its length, labelled with the shift name and its plant-local start date, `outsideShifts: false`; and the steps outside the shifts the range leaves around them
- [Ruling 57] `shiftBuckets` → each part of the range no occurrence covers (before the first, between two, after the last) is one step with `outsideShifts: true`, labelled with the plant date it starts on, also when it runs past midnight (14:00 on the 22nd to 06:00 on the 23rd is one step labelled `2026-11-22`)
- [Ruling 57] `shiftBuckets` with no occurrence → the whole range is one step outside the shifts
- [Ruling 57] `shiftBuckets` with occurrences that touch or overlap → no step between them; the steps cover the range from its `from` to its `to`
- `fixedBuckets` for a shift 06:00–14:00 asked at 10:42 → 20-minute steps from 06:00, 15 buckets: 14 whole ones (06:00–10:40) and the partial 10:40–10:42
- [HIGH] the same shift asked at 10:43 → the first 14 buckets keep exactly the same `from`/`to`; only the last one changes (10:40–10:43)
- `fixedBuckets` for a shift 06:00–16:00 → 25-minute steps

### boundaries
- CHANGED (Ruling 57): `shiftBuckets` for a night shift 22:00–06:00 that started before the range → its bucket starts at the range's start, and the rest of the range after it is a step outside the shifts
- [HIGH] `fixedBuckets` asked again at 10:43 → every earlier bucket keeps its times; only the last becomes 10:40–10:43 (steps are fixed from the period's start, never from the time elapsed)

RESOLVED: 15 buckets at 10:42, the first 14 unchanged at 10:43 (reason: arithmetic slip in the plan, fixed in commit e68ff18).

---

## deriveState
> target: performance/src/modules/monitoring/state.test.ts
> plan-task: 8

### happy path
- an active planned stop → `planned_stop`, `since` the planned stop's `startedAt`
- an open unplanned stop, no planned stop → `unplanned_stop`, `since` its `startAt`
- a running job order, no open stop, no stop ended after its start → `running`, `since` the job's `startTime`
- idle, last job order ended at 09:54 → `idle`, `since` 09:54 (the Live floor's "Last job ended 09:54")
- `asOf` is the given instant as ISO 8601 UTC with `Z`; `since` too when not null

### boundaries
- running on a job started at 07:00 after a stop that ended at 08:12 → `since` 08:12 (the later of the two)
- running on a job started at 07:00, the last stop ended at 06:30 → `since` 07:00
- idle on a work center that never had a job order → `since` null

### edge cases
- [HIGH] an active planned stop and an open unplanned stop together → `planned_stop` (the planned stop wins, as the OEE interval normalizer decides)
- [HIGH] an open unplanned stop and the job read failed → `unplanned_stop` (the stops decide first)
- [HIGH] an active planned stop and the job read failed → `planned_stop`
- [HIGH] no open stop and the job read failed → `null`
- only the four values `running`, `unplanned_stop`, `planned_stop`, `idle` ever appear; there is no offline state

---

## findMonitoringStops
> target: performance/src/modules/monitoring/stops.repository.test.ts
> plan-task: 8

### happy path
- an open unplanned stop (`endAt: null`) → `unplanned` `{ unplannedStopId, reasonId, reasonName, source, startAt }`, `source` `run_mode` or `manual`
- an active planned stop (`status: 'active'`) → `planned` `{ plannedStopId, reasonId, reasonName, source, startedAt, plannedEndAt }`, `source` one of `manual`, `scheduled`, `converted`, `template`
- an unplanned stop without a reason → `reasonId` and `reasonName` null
- `lastStopEndedAt` is the latest end of either kind (`endAt` of unplanned, `actualEndAt` of planned); a work center that never had a stop → `null`
- reason names come from a reason-name map cached for 300 s; after a reason is renamed, the next read in the same process shows the new name

### constraints
- unplanned stops have the partial index `{ workCenterId: 1, endAt: -1 }` where `endAt` is a date; planned stops `{ workCenterId: 1, actualEndAt: -1 }` where `actualEndAt` is a date

### boundaries
- [HIGH] 4 queries for 1 work center and 4 queries for 50 (`profileOperations`)
- [HIGH] 20 work centers with 2,000 ended stops of each kind each → each latest-end aggregation shows `DISTINCT_SCAN` and `totalDocsExamined` ≤ 20

### edge cases
- [HIGH] planned stops on record for tomorrow → ignored by the latest-end result (they sort after the last ended one on a start index)

---

## computePass
> target: performance/src/modules/oee/oee.compute.test.ts
> plan-task: 9

### happy path
- a job started 2 h ago in an 8 h shift begun 4 h ago: 7,200 s of job time with a 600 s planned stop → `plannedSeconds` 6,600
- the same job, standard 40/min → `plan` 4,400
- produced 9,120, scrap 140, adjustments −20 → `good` 8,960 (`produced + adjustments − scrap`)
- the same job → `byUom.pcs.planMinutes` 110
- the standard changes from 40/min to 60/min halfway → `plan` = 40 × the planned minutes before the change + 60 × the planned minutes after it
- the same standard change → `byUom.pcs.planMinutes` is still the planned minutes (each segment's plan ÷ its own rate, summed)
- two job orders of different units on one work center → `byUom` has both, each with its own `good`, `plan`, `scrap` and `planMinutes`
- CHANGED (Ruling 59): `composition.plannedMs` and `composition.runMs` equal the availability result's `oeeEligibleTimeMs` and `effectiveRunTimeMs`; `composition.jobs` equal the productivity breakdown's ratios and run times of the jobs that can be calculated; `composition.notCalculableJobs` is 0 when every job can
- [Ruling 59] a job whose productivity cannot be calculated (no standard) → left out of `composition.jobs` and counted in `composition.notCalculableJobs`; `plannedMs`, `runMs` and `quality` unchanged
- a job started before the shift → `jobProduced` > `produced`
- `planToEnd` with 3 h left, a recorded 30 min planned stop in it, at 40/min → 6,000
- `summary.oee` carries `status, oee, availability, productivity, quality` as unrounded ratios
- a speed-measured work center → `production.speed` is `{ value, occurredAt }` of the latest speed sample; a count-based one → `null`
- an adjustment falls in the bucket of its time
- buckets: each bucket's OEE equals `computePass` over that hour alone
- buckets: the buckets' `good` and `plan` sum to the pass totals
- `step: 'shift'` with two occurrences → two buckets, each labelled
- [Ruling 57] `step: 'shift'` with job time before the first occurrence, between two and after the last → a bucket for each of those parts, `outsideShifts: true`, labelled with its start's plant date; the buckets' `good`, `plan` and `scrap` add up to the pass
- [Ruling 57] steps `hour` and `day` → no bucket carries `outsideShifts`
- the same context and request computed twice → equal results; the context is not modified (pure)

### constraints
- `variant: 'production'` → the same production figures as `full`; `summary.oee`, `summary.composition`, `timeline` and `detail` are `null`
- counts outside a job window (a setup before the job started) → not in `produced`

### edge cases
- [HIGH] the same context with three unplanned stops added → the same `plan` (downtime stays in the plan; plan never reads unplanned stops)
- [HIGH] 60 more scrap with a reason that does not affect OEE → `good` 8,900, while the OEE quality ratio is unchanged (Review Focus 3)
- [HIGH] a scrap entry for 12:00–14:00 → half of its quantity in the 12–13 bucket and half in the 13–14 bucket (split by overlap) (Review Focus 3)
- [HIGH] a micro-stop that spans an hour edge → classified on its whole length before it is cut into the two buckets
- timeline: segments contiguous, in time order, durations summing to the period `[from, to]`, `kind` one of `running`, `unplanned_stop`, `planned_stop`, `idle`
- timeline: an unplanned stop inside a planned one → shows as `planned_stop`
- timeline: an unplanned segment without a reason → `reasonId: null`

---

## loadContexts
> target: performance/src/modules/oee/oee.load.test.ts
> plan-task: 9

### happy path
- [HIGH] 1, 10 and 50 pass requests → equal downstream calls (from `withRequestMetrics`), clients stubbed at HTTP
- every telemetry window of every request (whole period, each bucket, `[job.startTime, to]` for `jobProduced`, the latest speed) goes in one `summariesBatch` call
- stops come from `findStopsForOeeBatch`: one query per collection for all requests
- one load writes one `oee.loaded` line with its stage durations and the number of work centers

### constraints
- [HIGH] `variant: 'production'` → no unplanned-stop query is made

### edge cases
- [HIGH] two requests for the same work center with different periods (current shift and previous shift) in one call → each context holds its own period's job windows, stops and telemetry

---

## calculateOee (regression after the split)
> target: performance/src/modules/oee/oee.service.test.ts
> plan-task: 9

### happy path
- [HIGH] `calculateOee` over the existing scenarios → the same public results as before the split; the existing tests stay unchanged and pass

---

## OEE contract (regression)
> target: performance/src/modules/oee/__contract__/oee.contract.test.ts
> plan-task: 9

### happy path
- with the stubs answering the new batch routes, the existing OEE contract scenarios give unchanged results

---

## getPasses
> target: performance/src/modules/oee/pass.cache.test.ts
> plan-task: 10

### happy path
- [HIGH] ten concurrent `getPasses` for the same 10 requests → one `loadContexts` call and 10 passes in total (real Redis)
- a second call within 30 s → 0 passes
- after the TTL (test override) → 10 passes again
- asking only `summary` → only the `summary` keys are read
- every needed key is read with one `MGET`
- the four parts (`summary`, `timeline`, `buckets`, `detail`) of each computed pass are written with one pipeline
- `countPass` is called with the number of passes computed
- CHANGED (Rulings 57 and 59): keys are `pass:v3:{workCenterId}:{variant}:{step}:{fromIso}:{toIso}:{endIso}:{part}` under the service's Redis prefix

### boundaries
- a pass over a live period → its keys expire after 30 s
- a pass over a closed period (previous shift, yesterday, a past `from`/`to`) → 60 s
- two viewers whose requests fall in the same 30-second window → the same key (live `to` is now floored to 30 s)

### edge cases
- [HIGH] request A for work centers 1–10 is still loading when request B asks for 5–15 → B waits for 5–10 and loads only 11–15 (Review Focus 5)
- [HIGH] two requests needing the same passes at the same moment → the second waits for the first's load: one pass per work center and one `oee.loaded` line (Review Focus 5)

---

## GET /oee (range validation)
> target: performance/src/modules/oee/oee.validators.test.ts
> plan-task: 10

### happy path
- `range` alone, each of `currentShift`, `previousShift`, `today`, `yesterday` → valid
- `from` + `to` alone → valid

### constraints
- `range` with `from`/`to` → 400 `error.invalid_range`
- neither `range` nor `from`/`to` → 400 `error.invalid_range`
- `range=last7Days` (not one of `GET /oee`'s ranges) → 400

### boundaries
- `from` without `to` → 400 (neither form is complete)

---

## GET /oee (figures and ranges)
> target: performance/src/modules/oee/oee.service.test.ts
> plan-task: 10

### happy path
- an availability of 4 h 02 min of 4 h 24 min → `availability.ratio` 0.9167 (unrounded, not the rounded 92), `figures.plannedMs` 15,840,000 and `figures.runMs` 14,520,000
- every answer carries each factor's unrounded `ratio` and its `figures`: availability `{ plannedMs, runMs, downtimeMs, excludedStopMs }`, productivity `{ actualOutput, idealOutput, jobs: [{ jobOrderId, runMs, ratio, actualOutput, idealOutput }] }`, quality `{ total, good, oeeScrap, excludedScrap }`
- today's existing fields stay as they are, beside the new ones; there is no flag or query parameter for the figures
- `range=currentShift` goes through `getPasses` with `detail`; a second identical request within 30 s computes no pass
- a virtual work center with `range=currentShift` or `previousShift` → each contributor is calculated over its own current (or previous) shift (Decision 14)

RESOLVED: 200 with `range: null`, every factor and the OEE `status: 'no_context'`, and for the series an empty `buckets` (reason: the OEE analysis board's "No context" state means nothing ran in the range; a missing shift is the same situation for the screen, and a 4xx would make the screen treat a normal factory state as a client error).
- [HIGH] `GET /oee?range=currentShift` for a work center with no shift running now → 200, `range: null`, availability/productivity/quality/oee all `status: 'no_context'`
- [HIGH] `GET /oee/series?range=currentShift` with no shift running now → 200, `total` with every status `no_context`, `buckets: []`
- `GET /oee?range=previousShift` for a work center whose calendars hold no earlier shift → 200 with the same `no_context` shape

---

## GET /oee/series
> target: performance/src/modules/oee/oee.series.test.ts
> plan-task: 10

### happy path
- `currentShift` for an 8-hour shift 06:00–14:00 asked in its last hour → 8 hourly buckets (the last partial) and a total
- `currentShift` for the same shift asked at 10:42 → 5 buckets, the last 10:00–10:42
- `yesterday` → 24 buckets
- each bucket equals `GET /oee` over the same hour
- the answer is `{ data: { workCenterId, step: 'hour', total, buckets: [OeePublicResponse & { from, to }] } }`, each with unrounded ratios and figures
- `GET /oee?range=today` and `GET /oee/series?range=today` for the same work center within 30 s → the second computes no pass (both use the `full` pass with `hour` buckets)

### constraints
- `range=previousShift`, `last7Days` or a missing `range` → 400
- a missing `workCenterId` → 400

### boundaries
- `yesterday` on a day the plant's clocks go back (`PLANT_TIMEZONE=Europe/Berlin`, 2026-10-25) → 25 buckets

### edge cases
- [HIGH] a virtual work center of three contributors on different shifts → each bucket is the composition of the contributors' buckets aligned by plant-local start, and each contributor is loaded once
- a contributor without a bucket at that start → counts as `no_context` in that bucket's composition

### authorization
- [CRITICAL] a work center outside the caller's `workCenterIds` → refused as `GET /oee` refuses it; no OEE data in the answer
- [CRITICAL] the series needs the permission `GET /oee` needs (`readOee`); without it → 403 `auth.insufficient_permissions`

---

## GET /monitoring/work-centers
> target: performance/src/modules/monitoring/work-centers.service.test.ts
> plan-task: 11

### happy path
- no `include` → each entry has `workCenterId`, `code`, `name`, `state`, `job` and `errors`; no other section key is present
- CHANGED (Ruling 56): no `workCenterIds` → every active physical work center the caller can see
- [Ruling 56] no `workCenterIds`, an archived work center among the caller's `workCenterIds` → left out of the answer
- a caller who sees no work center → 200 with `data: []`
- 400 visible work centers → 400 answered (no cap)
- `state` → `{ value, since, asOf }`, derived as `deriveState` says
- `shift` → `{ shiftId, name, startedAt, endsAt }` of the current shift
- `job` → the running job order with `productCode`, `productName` and `uom` (the unit symbol), `plannedStartAt`, `dueAt`, `startTime`, `targetQuantity`
- `job` on a work center with no running job order → `null` with no error entry
- `production` → `good` = `produced − scrap + adjustments` (6,290 − 120 − 20 = 6,150 in the spec's example), all scrap counted whatever its reason
- `production.expected` = the standard's `idealOutputPerMinute` × `plannedSeconds / 60`, summed over the standards valid in the shift; the job order's `targetQuantity` is not used for it
- `production.plannedSeconds` = the job order's time inside the shift minus planned stops; unplanned stops stay in
- `production.jobProduced` = produced since the job order started; `production.speed` = `{ value, occurredAt }` for a speed-measured work center, otherwise `null`
- `production.asOf` and `oee.asOf` = the pass's `to`, now floored to 30 s (07:42:11 → 07:42:00)
- `stops` → `{ unplanned, planned }` with the shapes of `findMonitoringStops`, both with `reasonName`
- `operators` → `[{ operatorId, name, checkedInAt }]` newest first, `name` "Name Surname", an unknown user `name: null`
- `oee` → `{ status, oee, availability, productivity, quality, asOf }` with unrounded ratios for the current shift
- `oeePrevious` → `{ status, oee, availability, productivity, quality, from, to }` over the previous shift (Decision 9)
- `timeline` → contiguous segments from the shift's start to now, `{ kind, from, to, reasonId, jobOrderId }`
- `signal` → `receiving` when every bound tag's edge device is `online`
- `signal` → `not_receiving` when any bound tag's device is `offline`
- `signal` → `not_receiving` when any bound tag's device is `unknown`
- `signal` → `null` for a work center without bound tags
- `meta.serverTime` is present; `meta.shifts` groups the answered work centers' current shifts by `shiftId` and `startedAt` with `workCenterCount`, whatever sections were asked
- every instant ends in `Z`, durations are seconds, quantities and ratios are raw numbers; the wire shape matches spec §3.1's example
- one `monitoring.read` line per request with the endpoint, the sections, the number of work centers, the downstream calls, the cache hits and misses, the passes computed and each section's duration

### constraints
- a malformed id in `workCenterIds` → 400
- an unknown section in `include` → 400
- duplicate ids → each answered once
- there is no sort, state filter or limit parameter; the client orders and keeps the first 8

### boundaries
- pace: started 07:10, now 10:42, `jobProduced` 6,150, `targetQuantity` 20,000, `dueAt` 18:00 → `behind` (29.0 per minute, finish 18:39)
- pace: the same with `dueAt` 19:00 → `on_pace`
- pace: a computed finish exactly equal to `dueAt` → `on_pace` (finish ≤ `dueAt`)
- pace: `jobProduced` 0 → `not_started`
- pace: no `dueAt` → `null`
- pace: `jobProduced` 0 and no `dueAt` → `not_started` (the spec's rules are an ordered chain)
- pace: no running job order (`jobProduced` null) → `null`

### edge cases
- [HIGH] a work center with no current shift → `shift`, `production`, `oee`, `oeePrevious` and `timeline` are `null` with `monitoring.no_context`, while `state`, `job`, `stops`, `operators` and `signal` are present (Review Focus 1)
- [HIGH] work centers on Morning 06:00–14:00 and Day 07:00–19:00 → `meta.shifts` lists both with their work center counts (Review Focus 4)
- [HIGH] the operators stub answers 503 → HTTP 200, `operators` null with `monitoring.section_unavailable` in `errors`, the other sections present, and one `warn` line `monitoring.section_failed` with the section and the error
- a current shift with no previous shift (calendars start today) → `oeePrevious` is `null` with no error entry (nothing to show; `no_context` means no current shift)
- [HIGH] `include=state,stops,job,operators,signal` → equal downstream calls for 1, 10 and 50 work centers
- [HIGH] `include=oee,production,timeline` → one `loadContexts`; a following `GET /oee/series` for the same work center within 30 s computes 0 passes (shared `full` pass, `hour` step)
- `oeePrevious` uses a `full` pass over the previous shift with no buckets and reads only its `summary` part
- the error entries' messages come from the performance locales (`monitoring.section_unavailable`, `monitoring.no_context`) in every language

### authorization
- [CRITICAL] an id outside the caller's `workCenterIds`, even asked explicitly → left out of the answer
- [CRITICAL] a virtual work center id, even visible and asked explicitly → left out of the answer
- [Ruling 56] an archived work center id, even visible and asked explicitly → left out of the answer; with only archived ids, 200 with `data: []`
- [CRITICAL] a caller with `readJobOrders` only, asking `state,job,oee` → `job` present; `state` and `oee` `null` with `auth.insufficient_permissions`; HTTP 200
- [CRITICAL] `state` or `stops` with only one of `readUnplannedStops` and `readPlannedStops` → `null` with `auth.insufficient_permissions`
- [CRITICAL] `production` with `readJobOrders` but without `readProductionAdjustments` → `null` with `auth.insufficient_permissions`
- [CRITICAL] `shift` without `readSchedules`, `operators` without `readOperators`, `oee` or `oeePrevious` without `readOee`, `signal` without `readEdgeDevices` → that section `null` with `auth.insufficient_permissions`
- [CRITICAL] `timeline` needs `readJobOrders`, `readUnplannedStops` and `readPlannedStops`; missing any one → `null` with `auth.insufficient_permissions`
- [CRITICAL] `meta.shifts` is absent when the caller lacks `readSchedules`
- [CRITICAL] a caller whose permissions are `*` → every section answered
- [CRITICAL] `readPlantMetrics` does not widen this endpoint: a caller holding it still gets only their own `workCenterIds`

---

## GET /monitoring/production
> target: performance/src/modules/monitoring/production.service.test.ts
> plan-task: 12

### happy path
- three work centers in pcs → one `series` entry with `uom: 'pcs'`; `totals.good` = the sum of the work centers' `good`
- one more work center in m → a second `series` entry; each series' `totals.planMinutes` is its plan ÷ its rates, summed
- a work center that changes product (and unit) within the range → each job order adds to its own unit's series
- the buckets' `good`, `plan` and `scrap` sum to the series' totals; the API returns each bucket's own values, not cumulative ones
- `scrap` is returned per bucket and in `totals` on its own
- `currentShift` for an 8-hour shift → `step` `{ kind: 'time', seconds: 1200 }`, 20-minute buckets from the shift's start, `label` null
- `currentShift` → `range` `{ name: 'currentShift', from: the earliest current-shift start, to: now floored to 30 s, end: the latest current-shift end }`
- `today` → `step` `{ kind: 'time', seconds: 3600 }`, plant-local hourly buckets from plant midnight, the last partial
- CHANGED (Ruling 57): `last7Days` → `step` `{ kind: 'shift' }`, one bucket per shift occurrence of the six previous plant days and today, and one per stretch outside the shifts that holds production or plan
- `last30Days` → `step` `{ kind: 'day' }`, 30 daily buckets
- CHANGED (Ruling 57): `last7Days` with a calendar of two 12-hour shifts on weekdays and one 10-hour shift on Saturday → one bucket per occurrence with its real length, labelled with shift name and date, and the free hours of Saturday and Sunday the job order runs through as steps outside the shifts
- CHANGED (Ruling 57): `last7Days`: two work centers on the same shift occurrence → one bucket holding both; work centers on a Day shift beside Morning ones → separate buckets, each labelled; their steps outside the shifts that start at the same time on the same date are one
- [Ruling 57] `last7Days` → production outside the shift occurrences is in a step of its own, `outsideShifts: true`, labelled with the plant date it starts on; the shift steps carry `outsideShifts: false`; one work center's steps add up to its totals
- [Ruling 57] `last7Days` → a step outside the shifts whose `good`, `plan` and `scrap` are zero in every unit (a night with no job order) is left out of every series; a step stays when any unit has something in it
- [Ruling 57] `last7Days` → a shift step stays when it is zero in every unit, while an empty step outside the shifts is left out
- [Ruling 57] `last7Days` → a job order running through the night with no output keeps its step outside the shifts, with plan and zero `good`
- `planAtEnd` = plan to now + Σ `planToEnd` of the running job orders
- `forecastAtEnd` = `planAtEnd × good ÷ plan`: good 10,620, plan 11,280, planAtEnd 19,200 → 18,076.6 (unrounded)
- `asOf` = the range's `to`
- one `monitoring.read` line per request

### constraints
- `range` missing → 400
- `range` unknown (e.g. `previousShift`) → 400
- `today`, `last7Days` and `last30Days` → `planAtEnd` and `forecastAtEnd` `null`
- there is no unit-free series and no "behind" status in the answer

### boundaries
- `last30Days` → a day without a shift, on which no job order runs, has zero plan and zero production
- a refresh a minute later → every earlier bucket keeps its `from`/`to`; only the last one moves

### edge cases
- [HIGH] scrap with a reason that does not affect OEE → lowers `good` (Review Focus 3)
- [HIGH] a scrap entry for 12:00–14:00 entered at 14:30 → at the next refresh after the pass expires, `today`'s 12–13 and 13–14 buckets' `good` each drop by half its quantity (Review Focus 3)
- [HIGH] Morning 06:00–14:00 and Day 07:00–19:00 with `currentShift` → the span is 06:00–19:00 (`step.seconds` 1,950, 13 h ÷ 24), the Day work center adds nothing before 07:00 and the Morning one nothing after 14:00 (Review Focus 4)
- [HIGH] a work center without a current shift → left out of `currentShift` (Review Focus 1)
- [HIGH] unplanned stops do not lower `plan` (downtime kept in)
- [HIGH] the production passes make no unplanned-stop query
- the request makes one telemetry call (for up to 200 tags), with a counter reading at each bucket edge

RESOLVED: 200 with `range: null`, `step: null`, `series: []` (reason: same no-context rule as `GET /oee`; the screen shows an empty chart, not an error).
- [HIGH] `range=currentShift` when no active physical work center has a shift running now → 200, `range: null`, `step: null`, `series: []`

RESOLVED: `forecastAtEnd` is `null` while the plan to now is 0; `planAtEnd` is still given (reason: "at the current pace" has no pace to carry forward yet; 0 would look like a collapse and `planAtEnd` would claim the plan will be met).
- [HIGH] `currentShift` asked in the first seconds of the shift, or with all job time so far inside a planned stop (plan to now 0) → `forecastAtEnd: null`, `planAtEnd` present, no division by zero

RESOLVED: over the whole job window, minus planned stops, as spec §3.2's formula says (reason: performance has no shift-aware planned time, so a chart limited to shifts would disagree with OEE; a job left running overnight adds plan and shows as a gap, as it already lowers availability). CHANGED (Ruling 61): the chart's planned time is not the OEE's: the chart takes out every planned stop whatever its reason and keeps every unplanned stop, while the OEE takes out the stops whose reason does not affect OEE; they differ on purpose.
- CHANGED (Ruling 61): [HIGH] `today` with a job order left running through a night without any shift and no planned stop covering it → the night's buckets carry plan and zero `good` (the night is job time, which the OEE's planned time also counts here, as no stop covers it)

### authorization
- [CRITICAL] a user with `readPlantMetrics` and `workCenterIds: []` → the whole plant: every active physical work center
- [CRITICAL] a user with every section permission and every work center but without `readPlantMetrics` → 403 `auth.insufficient_permissions`
- [CRITICAL] the bootstrapped system admin (its role syncs every `PRIVILEGES` code on startup) → 200
- [CRITICAL] virtual and archived work centers → left out of every series and bucket

---

## GET /monitoring/plant
> target: performance/src/modules/monitoring/plant.service.test.ts
> plan-task: 12

### happy path
- A (planned 480 min, run 420, one job ratio 0.90 on 420 min, quality 0.98), B (planned 480, run 240 after a 4 h breakdown, one job ratio 0.95 on 240 min, quality 0.99), C (no job order) → availability 660 ÷ 960 = 0.6875
- the same → productivity (0.90 × 420 + 0.95 × 240) ÷ 660 = 0.9182
- the same → quality (0.98 × 378 + 0.99 × 228) ÷ 606 = 0.9838
- the same → OEE 0.6210 (= A × P × Q = good output time 596.16 ÷ planned 960) and `workCenterCount` 2 (C adds nothing)
- A with two job orders (ratio 0.80 on 200 min, 1.00 on 220 min) → the run-time-weighted productivity of both: (0.80 × 200 + 1.00 × 220 + 0.95 × 240) ÷ 660 = 0.9212
- `previous` composes each work center's previous shift with the same rules
- the answer is `{ data: { oee: { current, previous, workCenterCount }, states, shifts } }`; `current` has the status, the four ratios and `asOf`
- states: 2 running, 1 unplanned stop, 1 planned stop past its `plannedEndAt`, 1 idle → `{ running: 2, unplanned_stop: 1, planned_stop: 1, idle: 1, total: 5, overrunPlannedStops: 1 }`
- `states` comes from one batched stop read and one batched job read, counted with `deriveState`'s order
- `shifts` → the distinct current shifts with how many work centers run each
- the answer has no hourly part
- one `monitoring.read` line per request

### constraints
- a job ratio of 1.10 when the policy forbids productivity over 100% → counts as 1.00
- a job ratio of 1.10 when the policy allows it → counts as 1.10
- no work center with a job order → `current.status` `no_context`, never 0
- [Ruling 60] the same → `productivity` and `quality` `null`, `availability` and `oee` 0 as before
- no work center with a current shift → `current.status` `no_context`

### boundaries
- an active planned stop whose `plannedEndAt` equals `asOf` → not counted in `overrunPlannedStops` (only past it counts)
- a work center whose job started 2 minutes ago (2 min planned and run) beside one that ran 4 hours, with different row OEEs → the first weighs 2 minutes in every sum, and the plant OEE differs from the mean of the two rows' OEE

### edge cases
- [HIGH] a work center without a current shift → left out of `oee`, while its state still counts in `states` (Review Focus 1)
- [HIGH] Morning 06:00–14:00 and Day 07:00–19:00 → `shifts` lists both, and the OEE composes each work center inside its own shift, their times added (Review Focus 4)
- [HIGH] several job orders in one shift, one started before the shift → each enters with its own run time and ratio, clipped to the shift
- [HIGH] a job order in the shift whose whole time was downtime (no run time, no output) → its planned time lowers availability and it adds nothing to productivity's or quality's sums (spec §3.3)
- [HIGH] no current-shift pass is computed when `GET /monitoring/work-centers` has just computed the same work centers (the `summary` part is shared)

RESOLVED: `oee.previous` composes the same work centers as `oee.current` (those with a shift running now), each over its own previous shift (reason: "vs previous shift" must compare the same set; adding a work center that is not running now would move the comparison for a reason the viewer cannot see).
- [HIGH] work centers A and B on Morning now, C with no shift now but a shift last night → `oee.current` and `oee.previous` both compose A and B only; C counts in `states`

RESOLVED: run time with no output enters productivity with ratio 0 and its run time, as the formula says; the §3.3 edge case means a job order with job time but no run time (machine stopped all along), which adds no weight to productivity or quality (reason: a machine running without output is a real speed loss; a stopped machine is an availability loss; spec wording clarified).
- [HIGH] a job with 120 min run time and 0 output → productivity sums gain 0 × 120 in the numerator and 120 in the denominator
- [HIGH] a job with 120 min job time and 0 run time → availability counts 120 planned minutes with no run; productivity and quality get no weight from it

Ruling 59 (owner's question M2, decided 2026-12-01): a job order whose productivity cannot be calculated leaves productivity's weights, and the plant answer names its work centers.
- [Ruling 59] a job order whose productivity cannot be calculated (its product has no standard) beside one at 0.90 → plant productivity 0.90, not lowered by it; availability and quality unchanged; `workCenterCount` counts both
- [Ruling 59] the work centers whose current-shift productivity had such a job → one `{ part: 'oee', code: 'monitoring.productivity_not_calculable', workCenterIds }` entry in `errors`, with its message in every performance locale; `oee` still composed
- [Ruling 59] a job with run time and 0 output can be calculated → it counts with ratio 0, as the 120-minute line above says, and is not named in `errors`

Ruling 60 (owner's question M3, decided 2026-12-01): a plant factor with no weight is `null`, not 0; OEE is 0 when availability or productivity is 0 (no good output), A × P × Q when all three are numbers, `null` otherwise. The mixed cases above (a stopped job beside a running one, 0 output beside output) keep their values.
- [Ruling 60] every work center has job time and no run time → `availability` 0, `productivity` `null`, `quality` `null`, `oee` 0; `status` `ok`
- [Ruling 60] every job ran and produced nothing → `productivity` 0, `quality` `null`, `oee` 0 (no good output)
- [Ruling 60] run time with no job order in the productivity weights (its only job order cannot be calculated) → `availability` 1, `productivity` `null`, `quality` `null`, `oee` `null`; `status` `ok`

RESOLVED: `monitoring/plant` isolates its three parts like 3.1's sections: HTTP 200, a failed part (`oee`, `states`, `shifts`) is `null` with `{ part, code: 'monitoring.section_unavailable' }` in `errors` and one `warn` log. `monitoring/production` is one part: when a dependency fails it answers 503 `monitoring.section_unavailable` (reason: the spec's "one failing part does not fail the response" applies where there are parts; a chart without production or plan has nothing true to draw).
- [HIGH] telemetry stops answering → `monitoring/plant` 200 with `oee: null` and its error, `states` and `shifts` present; `monitoring/production` 503 `monitoring.section_unavailable`
- [HIGH] production stops answering → `monitoring/plant` 200 with `states: null` and `oee: null` with their errors, `shifts` present

Owner decision 2026-11-29 ("Kalanlarla göster", Ruling 32): the two lines above stand for a dependency that is down (the load fails, or a batch call the passes need fails): complete or absent. A work center whose own pass fails while the load succeeded is left out instead, and the figures cover the work centers that computed.
- [HIGH] A and B beside a count-based work center bound to a speed tag → `monitoring/plant` `oee.current` is the composition of A and B, `workCenterCount` 2, `errors` has `{ part: 'oee', code: 'error.tag_kind_mismatch', workCenterIds: [the third] }`
- [HIGH] the same three on `monitoring/production` → 200 with the chart over the other two and `errors: [{ part: 'production', code: 'error.tag_kind_mismatch', workCenterIds: [the third] }]`; `errors: []` when none is left out
- [HIGH] every work center with a shift now left out → `oee: null`, with the entry naming them all
- [HIGH] a work center left out of the current shift and of the previous → one entry for its code, `previous` composed over the rest

### authorization
- [CRITICAL] a user with `readPlantMetrics` and `workCenterIds: []` → the whole plant: every active physical work center, from `getActivePhysicalIds`
- [CRITICAL] a user with every section permission and every work center but without `readPlantMetrics` → 403 `auth.insufficient_permissions`
- [CRITICAL] the bootstrapped system admin → 200
- [CRITICAL] a visible virtual work center whose contributors are A and B → changes nothing in `oee`, `states` or `shifts`
- [CRITICAL] an archived work center → left out

---

## readPlantMetrics privilege
> target: packages/privileges/src/index.test.ts
> plan-task: 12

### happy path
- `PRIVILEGES` contains `{ code: 'readPlantMetrics', text: 'Read Plant Metrics' }`

### constraints
- the code is unique among `PRIVILEGES` and follows the camelCase verb+entity convention

---

## Acceptance on the real services
> target: e2e/src/monitoring/monitoring.e2e.test.ts
> plan-task: 13
> 2026-11-29 (final review I5): the 400 step, the durations, the Overview and the Redis memory moved to e2e/src/monitoring/monitoring.measure.test.ts (`pnpm test:measure`); the target keeps the call equality at 1, 10 and 50 work centers and every other scenario below

### happy path
- `seedFloor` for 10, 50 and 400 work centers → each monitoring endpoint's downstream calls (from its `monitoring.read` line) are equal for 1, 10 and 50 work centers; at 400 only the extra chunks of the internal batches are added
- the 400 run records the duration of the Overview's four requests, cold and warm, and of the Live floor's single request
- requests to `/api/v1/monitoring/*` through the gateway reach the performance service (the router rule includes the path prefix)

### edge cases
- [HIGH] 10 restricted users asking the same 10 work centers' `oee` within 30 s → passes total 10, not 100
- [HIGH] nobody asking for 60 s → no `oee.loaded` line
- [HIGH] production stopped with `stopService('production')` → HTTP 200; `job` and `production` `null` with `monitoring.section_unavailable`; `state` present where a stop is open and `null` with that error elsewhere; `stops`, `operators` and `signal` present; production restarted afterwards

### authorization
- [CRITICAL] a user without work center X → X absent from `monitoring/work-centers`; `GET /oee` and `GET /oee/series` for X refused
- [CRITICAL] the same user with `readPlantMetrics` → `monitoring/plant` and `monitoring/production` include X
- [CRITICAL] a user without `readOee` → `oee: null` with `auth.insufficient_permissions`
- [CRITICAL] a user without `readPlantMetrics` → 403 from `monitoring/plant` and from `monitoring/production`
