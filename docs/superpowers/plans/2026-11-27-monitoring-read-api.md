# Monitoring Read API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Overview, the Live floor, the wall display and OEE analysis get what they show for any number of work centers in a few requests. Each work center's current shift is calculated at most once per 30 seconds for everyone, and telemetry window summaries cost the same for a minute and for seven days.

**Architecture:** The plan works in three layers.

1. Telemetry answers produced and speed summaries by index seeks and prefix sums instead of reading every sample, and many tags in one internal call.
2. The performance service splits the OEE calculation into one batched load for all work centers that need it and a pure compute step. A computed pass (one work center, one period, its hourly buckets) is cached in parts that every screen and user share; only missing passes are computed, together, and a running pass is awaited instead of repeated.
3. Four monitoring endpoints compose screen answers from those passes and from uncached batched live reads.

**Tech Stack:** Express 5, Mongoose 9, MongoDB driver (`explain`), Zod 4, ioredis + `@mes/cache`, `@mes/events`, `@date-fns/tz`, Vitest + testcontainers, the `e2e/` harness.

**Spec:** `docs/superpowers/specs/2026-11-25-monitoring-read-api-design.md`, revised 2026-11-27 and 2026-11-28. Its section 9 holds the decisions this plan follows; no question is open.

## Global Constraints

- **Wire format:** instants ISO 8601 UTC with `Z`; durations in seconds; quantities and ratios as raw numbers (`CLAUDE.md` Date / Time).
- **Response format:** `{ data, meta }`; errors `{ error: { code, message, details? } }`.
- **Events:** ID-only; nothing goes through the realtime gateway.
- **No timers:** nothing recalculates on a timer; a pass runs only when a request needs it.
- **Cache lifetimes:**
  - work center snapshots, reasons, policy, user names: 300 s;
  - a work center's current and previous shift: until the current shift's `endsAt`, at most 300 s;
  - a pass over a live period: 30 s;
  - a pass over a closed period: 60 s;
  - state, job, stops, operators, signal: not cached.
- **Live periods:** a live period's `to` is now rounded down to the 30-second boundary.
- **Keys:** under the service's Redis prefix with a version segment: `pass:v1:{workCenterId}:{variant}:{step}:{fromIso}:{toIso}:{endIso}:{part}`, `shift:v1:{workCenterId}`, `user-name:v1:{userId}`.
- **Shared steps:** `full` passes for `currentShift`, `today` and `yesterday` always use `hour` buckets; `previousShift` and an explicit `from`/`to` use none. This is what lets `GET /oee`, the series and the monitoring sections share one key per work center. The chart uses `production` passes with its own steps.
- **State order:** active planned stop → `planned_stop`; else open unplanned stop → `unplanned_stop`; else running job order → `running`; else `idle`. The stops decide first.
- **Production formulas:**
  - `good = produced + adjustments − scrap`, with all scrap whatever its reason, and `produced` counted only inside job windows;
  - `expected` (the chart's `plan`) = `Σ idealOutputPerMinute × plannedSeconds / 60` over the standards valid in the period;
  - `plannedSeconds` = job time in the period minus planned stops; unplanned stops stay in, so plan never reads them;
  - a job order always has a standard.
- **Plant OEE composition** (spec §3.3):
  - availability = Σ run ÷ Σ planned;
  - productivity = Σ (job ratio × job run) ÷ Σ job run, with each ratio capped at 1 when the policy forbids over 100%;
  - quality = Σ (quality × net run) ÷ Σ net run;
  - OEE = A × P × Q.
  - A work center without a job order adds nothing to any sum.
- **OEE answers:** `GET /oee` and the series return unrounded ratios and the factor figures, always (spec §3.4).
- **Permissions and scope** (spec §3, start):
  - `monitoring/plant` and `monitoring/production` need only `readPlantMetrics`. They cover every active physical work center whatever the caller's `workCenterIds`.
  - `monitoring/work-centers`, `GET /oee` and `GET /oee/series` cover the caller's work centers only, with section permissions exactly as spec §3.1's table.
- **Virtual work centers:** never in `monitoring/work-centers`, `monitoring/production` or `monitoring/plant`. Only `GET /oee` and `GET /oee/series` (the OEE analysis screen) answer them.
- **No cap:** none on the number of work centers. Internal batch routes keep a per-call limit (200 ids or tags, 500 user names), and every client splits longer lists into chunks of that size, sent in parallel.
- **Logging:** every log call has `event`. Each monitoring request writes one `monitoring.read` line; each load writes one `oee.loaded` line; each telemetry batch call writes one `historian.summary_batch` line.
- **Tests:** real MongoDB and real Redis (testcontainers); never mock infrastructure. A test written before the code is seen failing first.
- **Code conventions:** `.js` import extensions in services; internal routes only on `/internal/v1`, never in `mountSharedRoutes`.

## Review Focus

1. **A work center with no shift running now.** In `monitoring/work-centers`, `shift`, `production`, `oee`, `oeePrevious` and `timeline` should be `null` with `monitoring.no_context`, while `state`, `job`, `stops`, `operators` and `signal` are still present. The chart and `monitoring/plant`'s OEE leave it out, while its state still counts in `states`. Test in Tasks 11 and 12.
2. **A counter reset inside a window, a window starting exactly on a sample, and a tag with no sample before the window.** The seek-based result should equal the current implementation's, flags included. Test in Task 2.
3. **Scrap entered with a reason that does not affect OEE, and scrap entered after the hour it covers.** OEE quality should ignore the first while the chart's `good` subtracts it. A scrap entry for 12:00–14:00 added at 14:30 should lower the 12–13 and 13–14 buckets by half each at the next refresh. Test in Tasks 9 and 12.
4. **Work centers on different shifts (Morning 06:00–14:00 and Day 07:00–19:00).** The chart should span 06:00–19:00 with each work center counted only inside its own shift, `meta.shifts` and `monitoring/plant`'s `shifts` should list both, and the plant OEE should compose each work center inside its own shift. Test in Tasks 11 and 12.
5. **Two requests needing the same passes at the same moment.** The second should wait for the first's load: one pass per work center, one `oee.loaded` line. Test in Task 10.

---

## File structure

| File | Responsibility |
|---|---|
| `telemetry/src/modules/historian/calculations/counter.calc.ts`, `speed.calc.ts` | Seek and prefix-sum summaries |
| `telemetry/src/modules/historian/calculations/__oracle__/*.ts` | Today's implementations, kept as the test oracle |
| `telemetry/src/modules/ingestion/ingestion.pipeline.ts`, `predecessor-cache.ts`, `historian.repository.ts` | `cumArea`, `seq`, the partial reset index |
| `telemetry/src/modules/historian/summaries-batch.{routes,validators,service}.ts` | `POST /internal/v1/historian/summaries:batch` |
| `telemetry/scripts/measure-summaries.ts` | The 1M-sample measurement |
| `performance/src/lib/request-metrics.ts` | Per-request counters in AsyncLocalStorage |
| `performance/src/lib/internal-api/*.client.ts` | Counted clients, new batch functions, chunking |
| `performance/src/modules/oee/oee.load.ts` | Batched context load for many work centers and periods |
| `performance/src/modules/oee/oee.compute.ts` | Pure compute of a pass: OEE, production, timeline, buckets |
| `performance/src/modules/oee/pass.cache.ts` | Parts, batch-on-miss, in-flight wait |
| `performance/src/modules/oee/oee.series.ts`, `virtual-work-center.ts` | Series and composition from passes |
| `performance/src/modules/monitoring/*` | Range, state, stops, the four endpoints |
| production, work-center and user `src/modules/internal/*-batch*` | Batch internal reads |
| `e2e/src/monitoring/*`, `e2e/src/support/{seed-floor,users,perf-log}.ts` | Baseline and acceptance |
| `docs/performance/monitoring-baseline.md` | The numbers, before and after |

---

### Task 1: Count the cost, then record the baseline

**Files:**
- Create: `performance/src/lib/request-metrics.ts` and its test
- Modify: `performance/src/lib/internal-api/production.client.ts`, `work-center.client.ts`, `telemetry-request.client.ts`, `run-mode-telemetry.client.ts` (count every HTTP attempt), `performance/src/lib/cache.ts` (count hits and misses)
- Create: `telemetry/scripts/measure-summaries.ts`, `e2e/src/support/seed-floor.ts`, `e2e/src/support/users.ts`, `e2e/src/support/perf-log.ts`, `e2e/src/monitoring/baseline.e2e.test.ts`, `docs/performance/monitoring-baseline.md`

**Interfaces:**
- Produces:
  - `withRequestMetrics<T>(fn: () => Promise<T>): Promise<{ result: T; metrics: RequestMetrics }>`
  - `countDownstreamCall(target: 'production' | 'work-center' | 'telemetry' | 'user'): void`
  - `countCache(hit: boolean): void`
  - `countPass(n: number): void`
  - `timeSection<T>(name: string, fn: () => Promise<T>): Promise<T>`
  - `currentMetrics(): RequestMetrics | undefined`
  - `RequestMetrics = { downstreamCalls: Record<string, number>; cacheHits: number; cacheMisses: number; passes: number; sections: Record<string, number> }`
  - e2e:
    - `seedFloor(api, { workCenters: number, shifts?: Array<{ name: string; startOffsetMin: number; durationMin: number }> }): Promise<SeededFloor>`
    - `createRestrictedUser(adminApi, permissions: string[], workCenterIds: string[]): Promise<Api>`
    - `readPerformanceLog(event: string, since: Date): Promise<LogLine[]>`

- [ ] **Step 1: Write the failing test.** `request-metrics.test.ts`: two concurrent `withRequestMetrics` runs call `countDownstreamCall('production')` 2 and 5 times across `await`s. They return 2 and 5, never each other's. Outside a run the counters do nothing and do not throw.
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/lib/request-metrics.test.ts`. Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement** on `AsyncLocalStorage`.
  - `countDownstreamCall` goes in each client's shared request helper.
  - `countCache` goes in the existing `cacheWrap`/`cacheWrapDedup` wrappers of `lib/cache.ts`; a hit is a non-null `cacheGet`. `@mes/cache` stays unchanged.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Write the telemetry measurement script.**
  - `measure-summaries.ts` starts a MongoDB testcontainer (`MONGO_IMAGE` from `@mes/testing`).
  - Through the ingestion pipeline's own sample builder, it writes one counter tag and one speed tag with 1,000,000 samples each, one per second, with a reset every 100,000 samples.
  - It runs `calculateProducedMulti` and `calculateSpeedAvgMulti` for windows of 1 h, 8 h and 7 days at the end of the data, and prints the duration and the documents read (the profiler's `docsExamined`) as JSON.
  - Add `"measure:summaries": "tsx scripts/measure-summaries.ts"` to `telemetry/package.json`.
- [ ] **Step 6: Write the e2e seeding.**
  - `seedFloor` creates N physical count-based work centers through the public API (helpers moved from `oee.e2e.test.ts`).
  - By default all share one 8-hour shift that started 4 h before the test's moment in plant time, so the suite passes at any hour. With `shifts`, work centers are spread over the given shifts in turn.
  - Each work center gets:
    - a standard;
    - a running job order started 2 h ago with `dueAt` 6 h ahead;
    - 60 strokes;
    - one closed unplanned stop with a reason;
    - one closed planned stop.
  - One virtual work center composes the first three.
  - `createRestrictedUser` creates a role with exactly the given permissions and a user with those work centers, then logs in.
  - `readPerformanceLog` reads the run's performance log file (the harness `logDir`) and returns the JSON lines whose `event` matches.
- [ ] **Step 7: Write `baseline.e2e.test.ts`.**
  - For 10, 50 and 400 work centers, record the downstream calls and duration of:
    - one `GET /oee` for a physical work center, and the same for the virtual one;
    - one refresh of a Live floor done the way the client would do it today, per tile:
      - `GET /oee`;
      - `GET /unplanned-stops?workCenterId&state=open`;
      - `GET /planned-stops?workCenterId&status=active`;
      - production `GET /job-orders?workCenterIds=X&runtimeState=running`;
      - work-center `GET /work-centers/X/operators`.
  - Assert the numbers are present, not their size, and write them to `e2e/logs/<run>/baseline.json`.
- [ ] **Step 8: Run**:
  - `pnpm --filter telemetry-service measure:summaries`;
  - `pnpm test:e2e -- monitoring/baseline`;
  - `pnpm test:capacity`.

  Expected: all finish. Copy every number into `docs/performance/monitoring-baseline.md` under "Before": the summary windows, the floor sizes, and the capacity test's result.
- [ ] **Step 9: Commit**: `feat: count downstream calls and record the monitoring baseline`.

### Task 2: Counter summaries by index seeks

**Files:**
- Create: `telemetry/src/modules/historian/calculations/__oracle__/counter.oracle.ts` (today's `calculateProducedMulti`, moved unchanged)
- Modify: `counter.calc.ts`, its test, `telemetry/src/modules/ingestion/historian.repository.ts`

**Interfaces:**
- Produces: `calculateProducedMulti(tagId: string, windows: ProducedWindowInput[]): Promise<ProducedMultiResult>`. The signature and result are unchanged. Windows may overlap; each is computed on its own.

- [ ] **Step 1: Write the failing tests** in `counter.calc.test.ts` (real Mongo).
  - Equivalence:
    - generate 20 seeded random streams of 2,000 counter samples through the ingestion sample builder, with resets, gaps, a stream with no sample before the first window, and windows whose edges fall exactly on samples;
    - for each stream, 30 random windows;
    - the new result equals `counter.oracle.ts`'s field by field: `value` and `qualityFlags`.
  - Cost:
    - on one stream of 100,000 samples with 3 resets, run a 1-minute window and a whole-range window with the profiler on (`profileOperations` from `@mes/testing`);
    - each window reads at most 4 documents plus one per reset inside it (`docsExamined`): at most 4 for the minute, at most 7 for the whole range;
    - the reset query uses the partial index (`explain` shows `IXSCAN` on `occurredAt_1_reset`).
- [ ] **Step 2: Run** `pnpm --filter telemetry-service exec vitest run src/modules/historian/calculations/counter.calc.test.ts`. Expected: the cost tests FAIL; equivalence passes against the old code.
- [ ] **Step 3: Implement.**
  - In `initializeHistorianCollection`, create the index `{ occurredAt: 1 }` named `occurredAt_1_reset`, with `partialFilterExpression: { reset: true }`.
  - Per window, read:
    - the first sample in `(from, to]` (sort ascending, `limit 1`);
    - the last one (sort descending, `limit 1`);
    - the reset samples in `(from, to]`;
    - the last sample at or before `from`, only when the first sample's `prevValue` is `null`.
  - Feed them to the existing `computeWindow` logic.
  - Run the windows of one tag in parallel.
- [ ] **Step 4: Run** the test file and the historian tests: `pnpm --filter telemetry-service exec vitest run src/modules/historian`. Expected: PASS.
- [ ] **Step 5: Commit**: `perf: read counter windows by index seeks instead of every sample`.

### Task 3: Speed summaries by prefix sums

**Files:**
- Create: `telemetry/src/modules/historian/calculations/__oracle__/speed.oracle.ts` (today's `calculateSpeedAvgMulti`, moved unchanged)
- Modify: `speed.calc.ts` and its test, `ingestion/ingestion.pipeline.ts`, `ingestion/predecessor-cache.ts`, `ingestion/historian.repository.ts` (`SpeedSample` gains `cumArea: number; seq: number`), `ingestion.pipeline.test.ts`

**Interfaces:**
- Produces:
  - `SpeedSample.cumArea`: value × milliseconds from the tag's first stored sample to this one. The first sample has 0; each next one has `pred.cumArea + pred.value × (occurredAt − pred.occurredAt)`.
  - `SpeedSample.seq`: 1 for the first sample, `pred.seq + 1` after it.
  - `calculateSpeedAvgMulti`: signature and result unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `ingestion.pipeline.test.ts`: three speed samples 10 at t0, 20 at t0+1 s, 5 at t0+3 s → `cumArea` 0, 10,000, 50,000 and `seq` 1, 2, 3. A sample dropped as `same_value` does not advance them. After a restart, the predecessor cache, reloaded from the last document, continues the chain.
  - `speed.calc.test.ts`:
    - Equivalence as in Task 2, against `speed.oracle.ts`, with windows inside a gap, before the first sample, and starting exactly on a sample. `valueArea`, `timeWeightedAverage`, `durationMs` and `sampleCount` must be equal (`valueArea` within 1e-6 relative).
    - Cost: at most 4 documents per window on 100,000 samples.
- [ ] **Step 2: Run** `pnpm --filter telemetry-service exec vitest run src/modules/ingestion src/modules/historian/calculations/speed.calc.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Ingestion computes the two fields from the predecessor it already holds, and the predecessor cache carries them.
  - A window's `valueArea` is `A(to) − A(from)`, where `A(t)` uses the last sample at or before `t` (0 when there is none).
  - `sampleCount` is `seq(last ≤ to) − seq(last < from)`.
- [ ] **Step 4: Run** the telemetry tests (`pnpm --filter telemetry-service test`) and `pnpm test:capacity`. Expected: PASS. The capacity result is no worse than Task 1's "Before"; write it into the baseline document under "After, ingestion".
- [ ] **Step 5: Commit**: `perf: keep a running speed integral so speed windows cost the same at any length`.

### Task 4: Telemetry batch read

**Files:**
- Create: `telemetry/src/modules/historian/summaries-batch.{routes,validators,service}.ts` and their tests
- Modify: `telemetry/src/core/loaders/express.ts` (internal router only), `telemetry/src/test/contracts/*` (the provider contract), `performance/src/lib/internal-api/telemetry.client.ts` and its test, performance's OEE contract stubs

**Interfaces:**
- Produces:
  - Route `POST /internal/v1/historian/summaries:batch`. The body is `{ items: Array<{ tagId: string; produced?: Window[]; speed?: Window[]; latest?: true; device?: true }> }` with 1–200 items and unique `tagId`s. `Window = { from, to }`, at most 500 windows per item.
  - The route answers `{ data: Record<tagId, SummaryItem | null> }`, with `SummaryItem = { produced?: ProducedMultiResult; speed?: SpeedMultiResult; latest?: { value: number; occurredAt: string } | null; device?: { status: 'online' | 'offline' | 'unknown' } | null }`. An unknown tag is `null`; asking produced of a non-counter tag gives `historian.counter_only` as that item's error, not a failed call.
  - Client: `summariesBatch(items: SummaryRequest[]): Promise<Record<string, SummaryItem | null>>`. It splits more than 200 items into chunks sent in parallel.
  - The route logs `historian.summary_batch` with the number of tags and windows and the documents read.

- [ ] **Step 1: Write the failing tests.**
  - Service, real Mongo: one counter tag, one speed tag, one unknown id.
    - Produced and speed equal the single-tag functions for the same windows.
    - `latest` is the last sample.
    - `device` is the status of the edge device whose `deviceKey` the tag carries.
    - The unknown id is `null`.
  - Validators: 201 items → 400; duplicate `tagId` → 400; a window with `from ≥ to` → 400.
  - Client (stubbed HTTP, as `telemetry.client.test.ts` does): 450 items → 3 calls, results merged.
- [ ] **Step 2: Run** `pnpm --filter telemetry-service exec vitest run src/modules/historian/summaries-batch` and `pnpm --filter performance-service exec vitest run src/lib/internal-api/telemetry.client.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the route, the service and the client. Tags and devices are read with one `find` each for the whole batch.
- [ ] **Step 4: Run** the tests and both services' `test:contract`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: summarize many tags in one internal call`.

### Task 5: Production batch reads

**Files:**
- Create: `production/src/modules/internal/work-center-jobs.{routes,validators,service}.ts`, `job-order-windows-batch.{routes,validators}.ts`, their tests
- Modify: `production/src/modules/internal/job-order-windows.service.ts`, `production/src/modules/job-order/job-order.model.ts` (index), `production/src/core/loaders/express.ts`, `production/src/test/contracts/performance.contract.test.ts`, `performance/src/lib/internal-api/production.client.ts`, performance's OEE contract stubs

**Interfaces:**
- Produces:
  - `POST /internal/v1/work-center-jobs:batch` `{ workCenterIds }` (1–200, unique) → `{ data: Record<id, { running: RunningJob | null; lastEndedAt: string | null }> }`, where `RunningJob = { jobOrderId, code, productId, productCode, productName, uom, targetQuantity, plannedStartAt, dueAt, startTime }` and `uom` is the unit's symbol.
  - `POST /internal/v1/job-order-windows:batch` `{ items: Array<{ workCenterId, from, to }> }` (1–200) → `{ data: Record<workCenterId, JobWindowWire[]> }`, the same shape as the single route.
  - Job orders get the partial index `{ workCenterId: 1, endTime: -1 }` named `workCenterId_1_endTime_-1_ended`, with `partialFilterExpression: { endTime: { $type: 'date' } }`.
  - Clients:
    - `findWorkCenterJobs(ids: string[]): Promise<Record<string, WorkCenterJobs>>`
    - `findJobWindowsBatch(items: Array<{ workCenterId: string; from: Date; to: Date }>): Promise<Record<string, JobWindow[]>>`
    - Both chunk at 200.
  - The existing `findProductStandardTimelinesBatch` and `findJobOrderRecordsBatch` (`production.client.ts:126`, `:154`) are reused. If their provider routes have a per-call limit, the client chunks at it.

- [ ] **Step 1: Write the failing tests** (`work-center-jobs.service.test.ts`, real Mongo).
  - Three work centers: A has a running job (product with code, name and uom), B two ended jobs, C none.
    - A → every field, `lastEndedAt` null;
    - B → `running` null, `lastEndedAt` = the later `endTime`;
    - C → both null.
  - Cost:
    - with 5,000 ended jobs per work center for 20 work centers, the last-end read is one aggregation;
    - `explain` shows `DISTINCT_SCAN` on `workCenterId_1_endTime_-1_ended`;
    - `totalDocsExamined` ≤ 20.
    - Check the `DISTINCT_SCAN` conditions for MongoDB 9 in its documentation (Context7) before writing the pipeline. If MongoDB chooses another plan, change the index or the pipeline until these two assertions hold; never loosen them.
- [ ] **Step 2: Run** `pnpm --filter production-service exec vitest run src/modules/internal/work-center-jobs.service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Running jobs come from one `find`.
  - The last end is one aggregation: `$match { workCenterId: { $in }, endTime: { $type: 'date' } }`, then `$sort { workCenterId: 1, endTime: -1 }`, then `$group { _id: '$workCenterId', lastEndedAt: { $first: '$endTime' } }`.
  - Products and units come from one `find` each.
  - The windows batch runs the existing bounded scan with one `$or` of `{ workCenterId, overlap(from, to) }` clauses.
- [ ] **Step 4: Run** the tests and `pnpm --filter production-service test:contract`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: read the jobs and job windows of many work centers in one call`.

### Task 6: Work-center batch reads

**Files:**
- Create in `work-center/src/modules/internal/`: `work-centers-batch.*`, `shifts-batch.*`, `operators-batch.*`, their tests
- Modify: `work-center/src/core/loaders/express.ts`, `work-center/src/test/contracts/internal-consumers.contract.test.ts`
- Modify in `performance/src/lib/internal-api/`: `work-center.client.ts` (batch snapshots from `wc:{id}`, misses fetched; `name` and `code` added; TTL 300 s); new `shift.client.ts`, `operators.client.ts`
- Modify: `performance/src/jobs/subscribers.ts`

**Interfaces:**
- Produces:
  - `POST /internal/v1/work-centers:batch` `{ ids }` → `{ data: Record<id, WorkCenterSnapshotWire | null> }`.
  - `POST /internal/v1/work-centers/shifts:batch` `{ workCenterIds, at }` → `{ data: Record<id, { current: ShiftOccurrence | null; previous: ShiftOccurrence | null }> }`, with `ShiftOccurrence = { shiftId, name, startedAt, endsAt }`.
    - `current` comes from `getEffectiveSchedule` and `currentRunningOccurrence` in `PLANT_TIMEZONE`.
    - `previous` is the latest occurrence that ended at or before `current.startedAt` (or `at` when there is no current shift). It is found by walking back day by day to the earliest date any calendar of the work center covers; `null` when none.
  - `GET /internal/v1/work-centers/active-physical` → `{ data: string[] }`: the ids of every work center that is physical and not archived. The plant scope of Task 12 reads it. One query; check that an index serves the `type` and status filter, and add one if none does.
  - `POST /internal/v1/work-centers/shift-occurrences:batch` `{ workCenterIds, from, to }` → `{ data: Record<id, ShiftOccurrence[]> }`. These are every occurrence that overlaps `[from, to]`, in time order, built with the same `getEffectiveSchedule` logic. The chart's `shift` step uses them.
  - `POST /internal/v1/operators/active:batch` `{ workCenterIds }` → `{ data: Record<id, Array<{ operatorId, checkedInAt }>> }`, newest first.
  - Clients:
    - `getWorkCentersByIds(ids)`
    - `getShifts(ids, at)`: cached under `shift:v1:{id}` until `current.endsAt`, at most 300 s
    - `getShiftOccurrences(ids, from, to)`: not cached; one call per chart request
    - `getActivePhysicalIds()`: cached under `wc-ids:v1:active-physical` for 300 s and deleted on every `work_center.*` event
    - `getActiveOperators(ids)`
    - Each chunks at 200.

- [ ] **Step 1: Write the failing tests**, with `at` fixed.
  - Shifts:
    - 06:00–14:00 at 07:42 Istanbul → `current.startedAt` `2026-11-23T03:00:00.000Z`, `previous` the 22:00–06:00 occurrence that started on 22 Nov;
    - a date exception replaces the shift;
    - at 14:00:05 with only that shift → `current` null and `previous` that day's 06:00–14:00;
    - a Monday 07:00 request after a shift-free weekend → `previous` is Friday's last occurrence;
    - a work center whose calendars start today, before its first shift → `previous` null.
  - Shift occurrences: for a 3-shift calendar over 16–23 Nov, every occurrence in order, including the night shift that started on 15 Nov and runs into the range; a shift-free exception day has none.
  - Operators: open check-ins only, newest first, one query for any number of ids.
  - Snapshots: archived ones are returned; an unknown id is null.
  - Active physical ids: two physical, one archived physical and one virtual work center → the two ids.
- [ ] **Step 2: Run** `pnpm --filter work-center-service exec vitest run src/modules/internal`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes (internal router only) and the clients.
- [ ] **Step 4: Invalidation in `subscribers.ts`:**
  - `work_center.schedule.changed` deletes `shift:v1:{workCenterId}`;
  - `work_center.shift.updated` and `deleted` run `cacheDelPattern('shift:v1:*')`, because these events carry no work center.

  Test with real Redis in a performance contract test: after the event, the next read misses.
- [ ] **Step 5: Run** the tests and both services' `test:contract`. Expected: PASS.
- [ ] **Step 6: Commit**: `feat: read snapshots, shifts and check-ins of many work centers in one call`.

### Task 7: Operator names

**Files:**
- Modify: `user/src/modules/user/user.internal.routes.ts`, `user.service.ts`, `user.validators.ts`, their tests
- Create: `performance/src/lib/internal-api/user.client.ts` and its test
- Modify: `performance/src/jobs/subscribers.ts`

**Interfaces:**
- Produces:
  - `POST /internal/v1/users/names:batch` `{ ids }` (1–500) → `{ data: Record<id, { name, surname } | null> }`.
  - `getUserNames(ids): Promise<Record<string, string | null>>` returns `"Name Surname"`. Each name is cached under `user-name:v1:{id}` for 300 s; misses are read in chunks of 500.

- [ ] **Step 1: Write the failing tests.**
  - user-service: two users and an unknown id → their names and `null`, and no other field (no email, no roles).
  - performance, real Redis: a second call for the same ids makes no HTTP call; after `user.updated {userId}`, that id is read again.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement** the route and the client. In the subscriber, delete `user-name:v1:{userId}` beside the existing auth-cache deletion.
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: read the names of many users in one call`.

### Task 8: Ranges, stops and state

**Files:**
- Create in `performance/src/modules/monitoring/`: `range.ts`, `stops.repository.ts`, `state.ts`, their tests
- Modify: `performance/src/config/index.ts` (`PLANT_TIMEZONE`, validated like user-service's), `docker-compose.yml` (pass it to performance), `performance/vitest*.config.ts` env, `performance/src/modules/unplanned-stop/unplanned-stop.model.ts` and `planned-stop/planned-stop.model.ts` (partial indexes)

**Interfaces:**
- Produces:
  - `resolveRange(name, now, shifts: { current: ShiftOccurrence | null; previous: ShiftOccurrence | null } | null): { from: Date; to: Date; end: Date; live: boolean } | null`. `name` is one of `currentShift`, `previousShift`, `today`, `yesterday`, `last7Days` or `last30Days`.
    - `currentShift`: from `current.startedAt`, to now floored to 30 s, end `current.endsAt`, live; `null` without a current shift.
    - `previousShift`: `previous.startedAt` → `previous.endsAt`, closed.
    - `today`: plant midnight → now floored to 30 s, end the next midnight, live.
    - `yesterday`: the previous plant day, closed.
    - `last7Days`: plant midnight six days ago → now floored, end the next midnight, live.
    - `last30Days`: plant midnight 29 days ago → now floored, end the next midnight, live.
  - `bucketsOf(range, step: 'hour' | 'day'): Array<{ from: Date; to: Date }>`: plant-local clock hours (or days) clipped to `[from, to]`; the last one partial.
  - `shiftBuckets(occurrences: ShiftOccurrence[], range): Array<{ from: Date; to: Date; label: string }>`: one bucket per occurrence, whatever its length, clipped to the range. The label is the shift name and its plant-local start date.
  - `fixedBuckets(start: Date, end: Date, to: Date, count: number): Array<{ from: Date; to: Date }>`: `count` equal steps of `(end − start) ÷ count` from `start`, cut at `to`, the last one partial. The chart uses it for `currentShift` with `count` 24.
  - `findMonitoringStops(workCenterIds: string[]): Promise<Record<string, { unplanned: OpenUnplanned | null; planned: ActivePlanned | null; lastStopEndedAt: Date | null }>>`
    - Four queries for any number of ids: open unplanned (`endAt: null`), active planned (`status: 'active'`), and one `DISTINCT_SCAN` aggregation per collection for the latest ended stop.
    - The aggregations use new partial indexes, as Task 5 does for job orders: `{ workCenterId: 1, endAt: -1 }` on unplanned stops where `endAt` is a date, and `{ workCenterId: 1, actualEndAt: -1 }` on planned stops where `actualEndAt` is a date. The existing start indexes cannot serve this, because planned stops on record for the future sort after the last ended one.
    - `OpenUnplanned = { unplannedStopId, reasonId, reasonName, source, startAt }`
    - `ActivePlanned = { plannedStopId, reasonId, reasonName, source, startedAt, plannedEndAt }`
    - Reason names come from a reason-name map cached for 300 s and dropped in-process on reason writes, as `policy.service.ts` does with the policy.
  - `deriveState(input: { planned; unplanned; running: RunningJob | null; jobReadFailed: boolean; lastStopEndedAt: Date | null; lastJobEndedAt: Date | null }, asOf: Date): State | null`
    - `State = { value: 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'; since: string | null; asOf: string }`.
    - The stops decide first; `null` only when no stop is open and the job read failed.
    - `since` follows spec §9 decision 6.

- [ ] **Step 1: Write the failing tests.**
  - `range.test.ts`:
    - 07:42:11 and 07:42:29 → the same `to`;
    - `today` at 01:30 Istanbul → from the previous day's 21:00Z;
    - `last7Days` on 23 Nov at 10:42 Istanbul → from 16 Nov 21:00Z, end 23 Nov 21:00Z;
    - `yesterday` on 23 Nov → 21 Nov 21:00Z to 22 Nov 21:00Z, not live;
    - `currentShift` without a shift → null;
    - `bucketsOf` for 06:30–10:42 → 06:30–07:00, then whole hours, then 10:00–10:42;
    - `bucketsOf(last7Days, 'day')` → 7 buckets;
    - `shiftBuckets` for a night shift 22:00–06:00 that started before the range → its bucket starts at the range's start;
    - `fixedBuckets` for a shift 06:00–14:00 at 10:42 → 20-minute steps, 15 buckets (14 whole ones from 06:00 to 10:40, then 10:40–10:42); for 06:00–16:00 → 25-minute steps; a request at 10:43 keeps the first 14 buckets' times unchanged.
  - `state.test.ts`:
    - the four states with their `since`;
    - planned and unplanned together → `planned_stop`;
    - running after a stop that ended at 08:12, on a job started at 07:00 → since 08:12;
    - idle, never had a job → since null;
    - open unplanned stop and the job read failed → `unplanned_stop`;
    - no stop and the job read failed → null.
  - `stops.repository.test.ts`, real Mongo:
    - 4 queries for 1 and for 50 work centers (`profileOperations`);
    - with 2,000 ended stops of each kind per work center for 20 work centers, plus planned stops on record for tomorrow, each latest-end aggregation shows `DISTINCT_SCAN` and `totalDocsExamined` ≤ 20, and the result ignores tomorrow's stops.
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/modules/monitoring`. Expected: FAIL.
- [ ] **Step 3: Implement** the files and the config. Plant midnight uses `TZDate` from `@date-fns/tz`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit**: `feat: resolve plant ranges and derive state from batched stop reads`.

### Task 9: Load once, compute in memory

**Files:**
- Create: `performance/src/modules/oee/oee.load.ts`, `oee.compute.ts`, their tests
- Modify: `performance/src/modules/oee/oee.service.ts` (`calculateOee` becomes load + compute for one work center), `oee.repository.ts` (`findStopsForOeeBatch`)

**Interfaces:**
- Consumes:
  - Task 4 `summariesBatch`;
  - Task 5 `findJobWindowsBatch`, `findWorkCenterJobs`, `findProductStandardTimelinesBatch`, `findJobOrderRecordsBatch`;
  - Task 6 `getWorkCentersByIds`;
  - Task 8 `bucketsOf`, `shiftBuckets`, `fixedBuckets`;
  - `normalize()` from `interval-normalizer.ts`; the availability, productivity and quality calcs.
- Produces:
  - `PassRequest = { workCenterId: string; from: Date; to: Date; end: Date; step: 'hour' | 'day' | 'shift' | { seconds: number } | null; shiftOccurrences?: ShiftOccurrence[]; variant: 'full' | 'production' }`
    - `full` computes OEE, production and timeline;
    - `production` computes production and plan only. It loads no unplanned stops and computes no OEE factor.
  - `loadContexts(requests: PassRequest[]): Promise<Map<PassRequest, OeeContext>>`
    - one call or query per source for all requests;
    - every telemetry window of every request (whole period, each bucket, `[job.startTime, to]` for `jobProduced`, the latest speed) goes in one `summariesBatch`;
    - one `oee.loaded` log line.
  - `findStopsForOeeBatch(items: Array<{ workCenterId; from; to }>): Promise<Record<string, { planned; unplanned }>>`: one query per collection.
  - `computePass(ctx: OeeContext, request: PassRequest): PassResult`, pure:
    - `PassResult = { summary: PassSummary; timeline: TimelineSegment[] | null; buckets: PassBucket[] | null; detail: OeePublicResponse | null }`
    - `PassSummary = { oee: OeeHeadline | null; composition: OeeComposition | null; production: ProductionFigures; from; to }`
    - `OeeHeadline = { status, oee, availability, productivity, quality }`, with unrounded ratios.
    - `OeeComposition = { plannedMs, runMs, jobs: Array<{ runMs: number; ratio: number }>, quality: { status, ratio } }`. These are the figures spec §3.3 sums across work centers.
    - `ProductionFigures = { produced, good, scrap, adjustments, plan, plannedSeconds, jobProduced: number | null, planToEnd: number | null, byUom: Record<string, { good: number; plan: number; scrap: number; planMinutes: number }>, speed: { value; occurredAt } | null }`
      - `planMinutes` is the unit's plan ÷ `idealOutputPerMinute`, summed over its job segments.
      - `good = produced + adjustments − scrap` with all scrap, whatever its reason; `produced` is counted inside job windows only.
      - `plan` = standard rate × planned seconds; it never reads unplanned stops.
      - `planToEnd` is the running job's standard rate × planned seconds from `to` to `end`, minus the planned stops on record in that time.
    - `PassBucket = { from; to; label: string | null; oee: OeeHeadline | null; composition: OeeComposition | null; production: Pick<ProductionFigures, 'byUom'> }`
    - `timeline` covers `[from, to]` contiguously; an unplanned segment without a reason has `reasonId: null`.

- [ ] **Step 1: Write the failing tests.**
  - `oee.compute.test.ts`, with contexts built in memory:
    - Production: a job started 2 h ago in an 8 h shift begun 4 h ago.
      - 7,200 s with a 600 s planned stop → `plannedSeconds` 6,600;
      - standard 40/min → `plan` 4,400;
      - produced 9,120, scrap 140, adjustments −20 → `good` 8,960;
      - `byUom.pcs.planMinutes` 110.
    - The standard changes from 40/min to 60/min halfway → `plan` is the sum of both segments.
    - Review Focus 3:
      - 60 more scrap with a reason that does not affect OEE → `good` 8,900, while the OEE quality ratio is unchanged;
      - a scrap entry for 12:00–14:00 → half in each of the 12–13 and 13–14 buckets.
    - The same context with three unplanned stops added → the same `plan` (downtime stays in the plan); `variant: 'production'` gives the same production figures as `full`.
    - Counts outside a job window (a setup before the job started) are not in `produced`.
    - Two job orders of different units on one work center → `byUom` has both, each with its own good and plan.
    - `composition`: `plannedMs` and `runMs` equal the availability result's `oeeEligibleTimeMs` and `effectiveRunTimeMs`, and `jobs` the productivity breakdown's ratios and run times.
    - A job started before the shift → `jobProduced` > `produced`.
    - `planToEnd` with 3 h left and a recorded 30 min planned stop in it, at 40/min → 6,000.
    - Buckets: each bucket's OEE equals `computePass` over that hour alone; the buckets' `good` and `plan` sum to the totals. With `step: 'shift'` and two occurrences there are two buckets, labelled.
    - A micro-stop that spans an hour edge is classified on its whole length before it is cut.
    - Timeline: segments contiguous, in order, durations summing to the period; an unplanned stop inside a planned one shows as planned.
  - `oee.load.test.ts`, real Mongo, clients stubbed at HTTP as the OEE contract test does:
    - downstream calls are equal for 1, 10 and 50 requests (from `withRequestMetrics`);
    - `variant: 'production'` makes no unplanned-stop query.
  - `oee.service.test.ts`: `calculateOee` over the existing scenarios gives the same public results as before. The existing tests stay unchanged and pass.
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/modules/oee`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Move the four stages of `calculateOee` into `loadContexts` (reads) and `computePass` (logic).
  - Telemetry results are attributed back to each window by index.
- [ ] **Step 4: Run** the OEE tests and `pnpm --filter performance-service test:contract`. Expected: PASS, and the existing OEE contract scenarios are unchanged.
- [ ] **Step 5: Commit**: `refactor: split the oee calculation into one batched load and a pure compute`.

### Task 10: Passes, shared and cached

**Files:**
- Create: `performance/src/modules/oee/pass.cache.ts` and its test (real Redis), `oee.series.ts` and its test
- Modify: `oee.service.ts`, `virtual-work-center.ts`, `oee.validators.ts`, `oee.controller.ts`, `oee.routes.ts`, the OEE OpenAPI registration, `packages/api-client/openapi/performance.json` (emit) and the generated types

**Interfaces:**
- Consumes: Task 9; Task 6 `getShifts`; Task 8 `resolveRange`, `bucketsOf`.
- Produces:
  - `getPasses(requests: PassRequest[], parts: Array<'summary' | 'timeline' | 'buckets' | 'detail'>): Promise<Map<PassRequest, Partial<PassResult>>>`
    1. Read every needed key with one `MGET`.
    2. Wait for the keys an in-process in-flight map holds.
    3. Load and compute the rest in one `loadContexts` call.
    4. Write all four parts of each computed pass with one pipeline: 30 s when live, 60 s when closed.
    5. Call `countPass` with the number computed.
  - `GET /oee` takes `range=currentShift|previousShift|today|yesterday` or `from`/`to`; exactly one form, otherwise 400 `error.invalid_range`.
  - When the named shift does not exist, `GET /oee` and the series answer 200 with `range: null` and every status `no_context`; the series has `buckets: []` (spec §3.4).
  - `GET /oee/series?workCenterId&range=currentShift|today|yesterday` → `{ data: { workCenterId, step: 'hour', total: OeePublicResponse, buckets: Array<OeePublicResponse & { from, to }> } }`.
  - `OeePublicResponse` gains, beside its current fields, each factor's unrounded `ratio` and its `figures` as spec §3.4 lists them:
    - availability `{ plannedMs, runMs, downtimeMs, excludedStopMs }`;
    - productivity `{ actualOutput, idealOutput, jobs }`;
    - quality `{ total, good, oeeScrap, excludedScrap }`.

    There is no flag.
  - A virtual work center:
    - composes its contributors' passes with the existing factor rules, per bucket as well;
    - for `currentShift` and `previousShift`, each contributor's own shift;
    - buckets align by their plant-local start, and a contributor without that bucket counts as `no_context`.

- [ ] **Step 1: Write the failing tests.**
  - `pass.cache.test.ts`, real Redis:
    - ten concurrent `getPasses` for the same 10 requests → one `loadContexts` call, 10 passes;
    - a second call within 30 s → 0 passes;
    - after the TTL (a TTL override for the test) → 10 again;
    - request A for work centers 1–10 is still loading when request B asks for 5–15 → B waits for 5–10 and loads only 11–15 (Review Focus 5);
    - asking only `summary` reads only the `summary` keys.
  - `oee.series.test.ts`:
    - an 8-hour shift → 8 buckets and a total;
    - `yesterday` → 24 buckets;
    - each bucket equals `GET /oee` over the same hour;
    - a virtual work center of three contributors on different shifts → each bucket is the composition of the contributors' buckets, and each contributor is loaded once.
  - `oee.validators.test.ts`: `range` alone is valid; `from`+`to` alone is valid; both or neither → 400.
  - `oee.service.test.ts`: an availability of 4 h 02 min of 4 h 24 min gives `ratio` 0.9167 (not the rounded 92), and `figures.plannedMs` 15,840,000 and `runMs` 14,520,000.
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/modules/oee`. Expected: FAIL.
- [ ] **Step 3: Implement.** `calculate()` (used by `GET /oee`) goes through `getPasses` with `detail`. Register the series path, then run `pnpm openapi:emit` and `pnpm --filter @mes/api-client generate`.
- [ ] **Step 4: Run** the tests, `pnpm --filter performance-service test:contract` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: share oee passes across requests and add the hourly series`.

### Task 11: `GET /monitoring/work-centers`

**Files:**
- Create in `performance/src/modules/monitoring/`: `work-centers.{validators,routes,controller,service,openapi}.ts`, their tests
- Modify: `performance/src/core/loaders/express.ts` (public router only), `docker-compose.yml` (add ``PathPrefix(`/api/v1/monitoring`)`` to the performance router rule), performance locales (`monitoring.section_unavailable`, `monitoring.no_context`) in every language, OpenAPI emit and generate

**Interfaces:**
- Consumes: Tasks 4–10.
- Produces: `GET /api/v1/monitoring/work-centers?workCenterIds&include`, exactly as spec §3.1.
  - The `production` section adds `pace: 'on_pace' | 'behind' | 'not_started' | null`, computed with spec §3.1's rule from `jobProduced`, `startTime`, `targetQuantity` and `dueAt`, with no read of its own.
  - `meta.shifts` groups the answered work centers' current shifts by `shiftId` and `startedAt`.

- [ ] **Step 1: Write the failing tests** (`work-centers.service.test.ts`; real Mongo and Redis; other services stubbed at HTTP).
  - Defaults:
    - no `include` → `state` and `job` only;
    - no `workCenterIds` → every visible physical work center;
    - hidden ids and virtual ones absent;
    - duplicates answered once;
    - a malformed id → 400;
    - an unknown section → 400;
    - 400 visible work centers → 400 answered.
  - Permissions: a caller with `readJobOrders` only, asking `state,job,oee` → `job` present; `state` and `oee` null with `auth.insufficient_permissions`.
  - Isolation: the operators stub answers 503 → HTTP 200, `operators` null with `monitoring.section_unavailable`, one `warn` log.
  - Review Focus 1: no current shift → the period sections null with `monitoring.no_context`, the others present.
  - Review Focus 4: two shifts → `meta.shifts` has both with their counts.
  - Pace:
    - started 07:10, now 10:42, `jobProduced` 6,150, target 20,000, `dueAt` 18:00 → `behind` (finish 18:39);
    - the same with `dueAt` 19:00 → `on_pace`;
    - `jobProduced` 0 → `not_started`;
    - no `dueAt` → `null`.
  - Cost:
    - `include=state,stops,job,operators,signal` → equal downstream calls for 1, 10 and 50 work centers;
    - `include=oee,production,timeline` → one `loadContexts` and the passes shared with a following `GET /oee/series` for the same work center within 30 s (0 passes on the second).
  - Logging: one `monitoring.read` line with the fields of spec §7.
  - Wire shape: as spec §3.1's example; instants end in `Z`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The service runs in order:
  1. scope;
  2. snapshots and shifts once;
  3. the asked sections with `Promise.allSettled` under `timeSection`, where the period sections share one `getPasses` call for the current shift (`full`, step `hour`) and `oeePrevious` one for the previous shift (`full`, no buckets, `summary` part only);
  4. a rejected section becomes `null` plus its error and `logger.warn('Monitoring section failed', { event: 'monitoring.section_failed', section, error })`;
  5. one `monitoring.read` line.

  Permissions are checked per section on `req.user.permissions`, where `*` passes.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: answer the live sections of many work centers in one request`.

### Task 12: `GET /monitoring/production` and `GET /monitoring/plant`

**Files:**
- Create in `performance/src/modules/monitoring/`: `production.{validators,routes,controller,service,openapi}.ts`, `plant.{routes,controller,service,openapi}.ts`, their tests
- Modify: `packages/privileges/src/index.ts` (add `{ code: 'readPlantMetrics', text: 'Read Plant Metrics' }`), its tests, OpenAPI emit and generate
- The web locale name (`privileges.readPlantMetrics`: "Read Plant Metrics" / "Fabrika metriklerini görüntüle") belongs to the Overview's frontend plan, as the guarded-page rule says.

**Interfaces:**
- Consumes: Tasks 6, 8, 10; Task 5 `findWorkCenterJobs` and Task 8 `findMonitoringStops`, `deriveState` for `states`.
- Produces:
  - `readPlantMetrics` in `PRIVILEGES`. The system admin role gains it on startup, as it does every privilege.
  - The plant scope: every active physical work center, from Task 6's `getActivePhysicalIds`. It does not depend on `req.user.workCenterIds`.
  - `GET /api/v1/monitoring/production?range=currentShift|today|last7Days|last30Days`, exactly as spec §3.2, over the plant scope.
    - Each range uses `production` passes with its fixed step:
      - `currentShift`: `{ seconds: span ÷ 24 }` from `fixedBuckets`;
      - `today`: `hour`;
      - `last7Days`: `shift`, with occurrences from Task 6's `getShiftOccurrences`;
      - `last30Days`: `day`.
    - Buckets of different work centers are added by start (by start and label for `shift`), separately for each unit. There is no unit-free series (spec §3.2).
    - No work center with a shift now → 200 with `range: null`, `step: null`, `series: []`. Plan to now 0 → `forecastAtEnd: null`. A failed dependency → 503 `monitoring.section_unavailable`.
  - `GET /api/v1/monitoring/plant`, exactly as spec §3.3, over the plant scope:
    - `oee` composes the `composition` of the work centers' current-shift passes (`summary`) and previous-shift passes (`summary`) with the time rule of the Global Constraints. It has no hourly part (owner, 2026-11-28);
    - `states` counts with `deriveState` from one batched stop read and one batched job read, plus `overrunPlannedStops`;
    - `shifts` groups the current shifts;
    - `oee.previous` composes the same work centers as `oee.current`, each over its own previous shift;
    - each part is isolated: a failed dependency makes that part `null` with `{ part, code: 'monitoring.section_unavailable' }` in `errors`, and the answer stays 200.
  - Both endpoints need `readPlantMetrics` and nothing else; without it they answer 403 `auth.insufficient_permissions`.

- [ ] **Step 1: Write the failing tests.**
  - Production:
    - three work centers in pcs → one `series` entry; `totals.good` = the sum of the rows' `good`;
    - one more in m → a second `series` entry; each series' `totals.planMinutes` is its plan ÷ its rates, which is what the screen picks the default unit by;
    - Review Focus 3: scrap with a reason that does not affect OEE lowers `good`;
    - `planAtEnd` = plan to now + Σ `planToEnd`;
    - `forecastAtEnd` = `planAtEnd × good ÷ plan` (the canvas's 10,620, 11,280 and 19,200 give 18,076.6);
    - `today`, `last7Days` and `last30Days` → `planAtEnd` and `forecastAtEnd` null;
    - `currentShift` for an 8-hour shift → 20-minute buckets;
    - `last30Days` → 30 daily buckets, and a day without a shift has zero plan and zero production;
    - `last7Days` with a calendar of two 12-hour shifts on weekdays and one 10-hour shift on Saturday → one bucket per occurrence with its real length, labelled by shift and date. Work centers on a Day shift beside Morning ones get their own buckets;
    - Review Focus 4: Morning and Day shifts with `currentShift` → the span is 06:00–19:00 and each work center counts only inside its own shift;
    - a work center without a current shift is left out of `currentShift`;
    - the production passes make no unplanned-stop query;
    - virtual and archived work centers are left out;
    - `range` missing or unknown → 400.
  - Scope and permission, for both endpoints:
    - a user with `readPlantMetrics` and `workCenterIds: []` gets the whole plant;
    - a user with every section permission and every work center but without `readPlantMetrics` gets 403;
    - the system admin has `readPlantMetrics` after startup.
  - States: 2 running, 1 unplanned stop, 1 planned stop past its `plannedEndAt`, 1 idle → `{ running: 2, unplanned_stop: 1, planned_stop: 1, idle: 1, total: 5, overrunPlannedStops: 1 }`; a work center without a current shift still counts in `states`.
  - Plant OEE, with numbers worked out by hand in the test:
    - A: planned 480 min, run 420 min, one job ratio 0.90 on 420 min, quality 0.98.
    - B: planned 480 min, run 240 min (a 4 h breakdown), one job ratio 0.95 on 240 min, quality 0.99.
    - C: no job order.
    - Then: availability = 660 ÷ 960 = 0.6875; productivity = (0.90 × 420 + 0.95 × 240) ÷ 660 = 0.9182; quality = (0.98 × 378 + 0.99 × 228) ÷ 606 = 0.9838; OEE = 0.6210. `workCenterCount` is 2 (C adds nothing).
    - A with two job orders (ratio 0.80 on 200 min, 1.00 on 220 min) gives the run-time-weighted productivity of both.
    - A job ratio of 1.10 counts as 1.00 when the policy forbids over 100%.
    - No work center with a job order → `current.status` `no_context`, never 0.
    - A visible virtual work center whose contributors are A and B changes nothing.
    - `previous` uses each work center's previous shift.
    - No current-shift pass is computed when Task 11's endpoint has just computed the same work centers.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, register both paths, emit and generate.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: plant production chart and plant figures for the overview`.

### Task 13: Acceptance on the real services

**Files:**
- Create: `e2e/src/monitoring/monitoring.e2e.test.ts`
- Modify: `docs/performance/monitoring-baseline.md` ("After"), the spec (status Accepted)

- [ ] **Step 1: Write the tests** (spec §8), with `seedFloor` for 10, 50 and 400 work centers:
  - Downstream calls of each monitoring endpoint, from the `monitoring.read` line: equal for 1, 10 and 50 work centers; at 400 only the extra chunks of the internal batches.
  - The 400 run records:
    - the duration of the Overview's four requests, cold and warm;
    - the Live floor's single request.
  - 10 restricted users asking the same 10 work centers' `oee` within 30 s → passes total 10.
  - Nobody asking for 60 s → no `oee.loaded` line.
  - Production stopped with `stopService('production')`:
    - HTTP 200;
    - `job` and `production` null with `monitoring.section_unavailable`;
    - `state` present where a stop is open, null with that error elsewhere;
    - `stops`, `operators` and `signal` present.

    Restart production afterwards.
  - Visibility:
    - a user without one work center does not see it in `monitoring/work-centers`, `GET /oee` or the series;
    - the same user with `readPlantMetrics` gets plant figures that include it.
  - Permissions: a user without `readOee` gets `oee: null` with `auth.insufficient_permissions`; a user without `readPlantMetrics` gets 403 from `monitoring/plant` and `monitoring/production`.
- [ ] **Step 2: Run** `pnpm test:e2e -- monitoring` and `pnpm --filter telemetry-service measure:summaries`. Expected: PASS. Fix the cause of any failure; never loosen an assertion.
- [ ] **Step 3: Record "After"** beside "Before" in `docs/performance/monitoring-baseline.md`, with the same seed and in the same table. Set the duration budgets from the two; none is invented without a baseline. If the cold request at 400 work centers is slower than the owner accepts, bring the numbers to the owner before building spec §5's "serve the previous value" step.
- [ ] **Step 4: Update the spec**: status Accepted, with any measured budget from Step 3.
- [ ] **Step 5: Run** `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:contract`, `pnpm test:e2e`, `pnpm test:capacity`. Expected: all green.
- [ ] **Step 6: Commit**: `test: measure the monitoring api against the baseline on the real services`.
