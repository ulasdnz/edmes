# Monitoring Read API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One request returns the state, shift, job, production, stops, operators, OEE and timeline of many work centers, computing only the sections asked for, with OEE cached so ten screens cost one calculation.

**Architecture:** A `monitoring` module in the performance service orchestrates per request: scope to the caller's visible work centers, load the shared context once, run each asked section in parallel and batched across work centers, turn a failing section into `null` plus an error. The other services gain batch internal reads so the number of downstream calls does not grow with the number of work centers. OEE gets a preloaded-context entry point, a Redis cache with singleflight, named ranges and an hourly series.

**Tech Stack:** Express 5, Mongoose 9, Zod 4, ioredis + `@mes/cache` (`cacheWrapDedup`, `singleflight`), `@mes/events`, `@date-fns/tz` for plant-local ranges, Vitest + testcontainers, the `e2e/` harness.

**Spec:** `docs/superpowers/specs/2026-11-25-monitoring-read-api-design.md`. Design reference: the "Edmes Web App" canvas boards Overview (`Main`), Live floor, Wall display and OEE analysis.

## Decisions this plan makes (owner to confirm when reviewing the plan)

The spec's open questions and what the canvas adds, settled here so the tasks are unambiguous:

1. **Batch internal reads (spec §9.1):** new batch routes in production, work-center and user-service (Tasks 2–4). Existing per-work-center routes stay.
2. **Operator names (spec §9.2):** the canvas shows operator names on the Live floor and in the Overview's Operators column, so `operators` returns `{ operatorId, name, checkedInAt }`. The names come from one user-service batch read cached per user for 5 minutes and dropped on `user.updated`.
3. **Ranges (spec §9.3), as the canvas draws them on 2026-11-27:** the Overview offers Current shift, Today and Last 24 h, so `GET /monitoring/work-centers` takes `range=currentShift|today|last24h`. OEE analysis offers Current shift, Today and Yesterday (Last 7 days and Custom were removed from the board), so `GET /oee` and `GET /oee/series` take `range=currentShift|today|yesterday`. `GET /oee` keeps its `from`/`to` form (spec §3.3); `GET /oee/series` takes the named range only, because no screen asks a series for another period, and its buckets are always one hour (at most 24).
4. **Product name, code and unit** come from production's batch job read, which joins them there (one call, no product cache in performance). This replaces spec §5's 5-minute product-name cache.
5. **The canvas needs two values the spec does not list:**
   - `production.jobProduced`: produced since the job order started. It drives the Live floor's "18,400 / 24,000 pcs" progress against `job.targetQuantity`, while `produced` is the range's quantity ("Produced this shift").
   - `reasonName` on both stops: the Wall display's "Reason: Mold change".
6. **`state.since`:**
   - `planned_stop`: the planned stop's start.
   - `unplanned_stop`: its `startAt`.
   - `running`: the later of the job order's `startTime` and the end of the last stop of that work center that ended after it.
   - `idle`: the end of the work center's last job order (the Live floor's "Last job ended 09:54"); `null` when it never had one.
7. **No cap on the number of work centers** (owner, 2026-11-27: the Overview and the Live floor show the whole factory, so a 400-machine plant gets all 400). Without `workCenterIds` the answer holds every visible work center. The internal batch routes keep a per-call limit (200, user names 500); the performance clients split a longer list into chunks of that size, so the limit never reaches the caller. Section 8's measurement adds 400 work centers beside 10 and 50.
8. **Virtual work centers are not part of the monitoring answer** (owner, 2026-11-27: the factory wants the real production; a virtual row would count its contributors' OEE a second time in the averages and add a machine that does not exist to the state counts). `GET /monitoring/work-centers` answers physical work centers only: without `workCenterIds` the virtual ones are left out, and a virtual id in `workCenterIds` is absent from the answer the way a hidden one is. A virtual work center's OEE stays on `GET /oee` and `GET /oee/series` (the OEE analysis screen).

## Global Constraints

- Instants on the wire are ISO 8601 UTC with `Z`; durations are seconds; quantities are raw numbers (spec §3.1, `CLAUDE.md` Date / Time).
- Response format: `{ data, meta }` for this GET; errors `{ error: { code, message, details? } }` (`CLAUDE.md` API Design).
- Events stay ID-only; no payload goes through the realtime gateway (spec §2 non-goals).
- No background recalculation timer (spec §5).
- Cache keys live under the service's Redis prefix with a version segment: `oee:v1:…`, `monitoring:v1:…` (spec §5).
- Named range `to` is now rounded down to the 30-second boundary (spec §5).
- Lifetimes:
  - work center snapshots, reasons, policy and user names: 5 min;
  - a work center's active shift: until its `endsAt`, at most 5 min;
  - produced of the running job order: 10 s;
  - OEE and timeline for a named range: 30 s;
  - OEE for a closed `from`/`to`: 60 s.
- State order: active planned stop → `planned_stop`; else open unplanned stop → `unplanned_stop`; else running job order → `running`; else `idle`. Four states, no fifth (spec §4).
- `good = produced − scrap + adjustments`; `expected = Σ idealOutputPerMinute × plannedSeconds/60` over the standards valid in the range, `null` without a valid standard (spec §3.1).
- Section permissions exactly as spec §3.1's table.
- Every log call carries `event`; one `monitoring.read` line per request, one `oee.calculated` line per calculation (spec §7).
- Tests use real MongoDB and, for caches, real Redis (testcontainers); never mock infrastructure (`CLAUDE.md` Test Philosophy).
- Every `.ts` import in services uses `.js`; internal routes go on `/internal/v1` only, never in `mountSharedRoutes`.

## Review Focus

1. **A work center with no shift at the current time, asked with `range=currentShift`.** `shift`, `production`, `oee` and `timeline` should be `null` with `monitoring.no_context`; `state`, `job`, `stops` and `operators` should still be present. Test in Task 8.
2. **A running job order whose product has no valid standard for that work center.** `production.expected` should be `null`, the other production fields present, and no error. Test in Task 7.
3. **`workCenterIds` with ids the caller cannot see, duplicates and a malformed id.** Hidden ids are absent and duplicates are answered once; a malformed id gives a 400. Test in Task 8.
4. **A planned and an unplanned stop open together (overlapping records).** `state` is `planned_stop` and both stops are listed. Test in Task 5.
5. **A shift that ended seconds ago.** `currentShift` resolves the next running shift, or `no_context` when none runs. A request at 07:42:11 and one at 07:42:29 share one OEE cache key. Test in Task 5.

---

## File structure

| File | Responsibility |
|---|---|
| `performance/src/lib/request-metrics.ts` | Per-request counters in AsyncLocalStorage: downstream calls, cache hits and misses, section durations |
| `performance/src/lib/internal-api/*.client.ts` | Existing clients, counted; new batch functions |
| `performance/src/lib/internal-api/user.client.ts` | New: user names batch, cached |
| `performance/src/modules/monitoring/monitoring.validators.ts` | Query schema |
| `performance/src/modules/monitoring/monitoring.routes.ts`, `.controller.ts`, `.openapi.ts` | `GET /monitoring/work-centers` |
| `performance/src/modules/monitoring/monitoring.service.ts` | Orchestrator: scope, context, sections, isolation, the `monitoring.read` log |
| `performance/src/modules/monitoring/range.ts` | Named range resolution in plant time, 30 s rounding |
| `performance/src/modules/monitoring/state.ts` | Pure state derivation and `since` |
| `performance/src/modules/monitoring/timeline.ts` | Pure timeline segments |
| `performance/src/modules/monitoring/production-section.ts` | produced, jobProduced, expected, plannedSeconds, scrap, adjustments, good |
| `performance/src/modules/monitoring/stops.repository.ts` | Batched open stops, active planned stops, last ended stop per work center |
| `performance/src/modules/oee/oee.cache.ts` | Cached OEE and the virtual assembly from contributors |
| `performance/src/modules/oee/oee.series.ts` | Hourly buckets from one context |
| production `src/modules/internal/work-center-jobs*.ts`, `job-order-windows-batch*.ts` | Batch job reads |
| work-center `src/modules/internal/work-centers-batch*.ts`, `current-shifts-batch*.ts`, `operators-batch*.ts` | Batch reads |
| user `src/modules/user/user.internal.routes.ts` (+ service, validators) | Names batch |
| `e2e/src/monitoring/*.e2e.test.ts`, `e2e/src/support/{seed-floor,users,perf-log}.ts` | Baseline and acceptance on real services |
| `docs/performance/monitoring-baseline.md` | The measured numbers, before and after |

---

### Task 1: Count the cost, then record the baseline

**Files:**
- Create: `performance/src/lib/request-metrics.ts`, `performance/src/lib/request-metrics.test.ts`
- Modify: `performance/src/lib/internal-api/production.client.ts`, `work-center.client.ts`, `telemetry-request.client.ts`, `run-mode-telemetry.client.ts` (count each HTTP call), `performance/src/lib/cache.ts` (count hits and misses), `performance/src/modules/oee/oee.service.ts` (stage timing and the `oee.calculated` log)
- Create: `e2e/src/support/seed-floor.ts`, `e2e/src/support/users.ts`, `e2e/src/support/perf-log.ts`, `e2e/src/monitoring/baseline.e2e.test.ts`, `docs/performance/monitoring-baseline.md`

**Interfaces:**
- Produces:
  - `withRequestMetrics<T>(fn: () => Promise<T>): Promise<{ result: T; metrics: RequestMetrics }>`
  - `countDownstreamCall(target: 'production' | 'work-center' | 'telemetry' | 'user'): void`
  - `countCache(hit: boolean): void`
  - `timeSection<T>(name: string, fn: () => Promise<T>): Promise<T>`
  - `currentMetrics(): RequestMetrics | undefined`
  - `RequestMetrics = { downstreamCalls: Record<string, number>; cacheHits: number; cacheMisses: number; sections: Record<string, number> }`
  - e2e: `seedFloor(api, { workCenters: number }): Promise<SeededFloor>`, `createRestrictedUser(adminApi, permissions: string[], workCenterIds: string[]): Promise<Api>`, `readPerformanceLog(event: string, since: Date): Promise<LogLine[]>`

- [ ] **Step 1: Write the failing test.** `request-metrics.test.ts`: two concurrent `withRequestMetrics` runs, each calling `countDownstreamCall('production')` a different number of times (2 and 5) across `await`s, return 2 and 5, never each other's. Outside a run, `countDownstreamCall` does nothing and does not throw.
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/lib/request-metrics.test.ts`. Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement** `request-metrics.ts` on `AsyncLocalStorage`. Call `countDownstreamCall` in each client's shared `request` helper (one count per HTTP attempt) and `countCache` in `cacheWrap`/`cacheWrapDedup` of `lib/cache.ts`. A hit is a non-null `cacheGet`. Wrap the existing `cacheWrap` instead of changing `@mes/cache`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Add the `oee.calculated` log.** In `calculateOee`, time each stage and log `logger.info('OEE calculated', { event: 'oee.calculated', workCenterId, fromCache: false, stagesMs: { context, availability, records, output, quality }, downstreamCalls })`. Test it in `oee.service.test.ts` by spying on the logger mock: one line per calculation, with `stagesMs` keys present and `fromCache: false`.
- [ ] **Step 6: Write the e2e seeding.**
  - `seedFloor` creates N physical count-based work centers through the public API, using the `oee.e2e.test.ts` helpers moved into `seed-floor.ts`. All of them share one 8-hour shift built around the moment the test runs (it started 4 h before now in plant time), so the suite passes at any hour, CI at night included.
  - Each one gets a standard and a running job order started 2 h ago, 60 strokes, one closed unplanned stop with a reason and one closed planned stop. One more work center is virtual, composed of the first three.
  - `createRestrictedUser` creates a role with exactly the given permissions, then a user with those work centers, and logs in.
  - `readPerformanceLog` reads the run's performance log file (the harness `logDir`) and returns the JSON lines whose `event` matches.
- [ ] **Step 7: Write `baseline.e2e.test.ts`.**
  - For 10, 50 and 400 work centers, record:
    - downstream calls and duration of one `GET /oee` for a physical work center;
    - the same for the virtual one;
    - everything a 10-tile Live floor asks in one refresh today: per tile `GET /oee`, `GET /unplanned-stops?workCenterId&state=open`, `GET /planned-stops?workCenterId&status=active`, production `GET /job-orders?workCenterIds=X&runtimeState=running`, work-center `GET /work-centers/X/operators`.
  - The test asserts the numbers are present, not their size, and writes them to `e2e/logs/<run>/baseline.json`.
- [ ] **Step 8: Run** `pnpm test:e2e -- monitoring/baseline`. Expected: PASS. Copy the numbers into `docs/performance/monitoring-baseline.md` under "Before".
- [ ] **Step 9: Commit**: `feat: count downstream calls and record the monitoring baseline`.

### Task 2: Production batch job reads

**Files:**
- Create: `production/src/modules/internal/work-center-jobs.{routes,validators,service}.ts` with its `.test.ts`, and `production/src/modules/internal/job-order-windows-batch.{routes,validators}.ts`
- Modify: `production/src/modules/internal/job-order-windows.service.ts` (export a many-work-center form), `production/src/core/loaders/express.ts` (mount on `/internal/v1` only), `production/src/test/contracts/performance.contract.test.ts`
- Modify: `performance/src/lib/internal-api/production.client.ts`, `performance/src/modules/oee/__contract__/oee.contract.test.ts` stubs

**Interfaces:**
- Produces:
  - Provider route `POST /internal/v1/work-center-jobs:batch` with body `{ workCenterIds: string[] }` (1–200, unique).
    - Answers `{ data: Record<workCenterId, { running: RunningJob | null, lastEndedAt: string | null }> }`.
    - `RunningJob = { jobOrderId, code, productId, productCode, productName, uom, targetQuantity, startTime }`, where `uom` is the unit's `symbol`.
  - Provider route `POST /internal/v1/job-order-windows:batch` with body `{ workCenterIds: string[], from, to }`.
    - Answers `{ data: Record<workCenterId, JobWindowWire[]> }`, same shape as the existing single route.
  - Client:
    - `findWorkCenterJobs(workCenterIds: string[]): Promise<Record<string, WorkCenterJobs>>`
    - `findJobWindowsBatch(workCenterIds: string[], range: { from: Date; to: Date }): Promise<Record<string, JobWindow[]>>`
  - Every requested id is a key in the answer, empty or null when it has nothing.
  - Both client functions split a list longer than 200 into chunks of 200, sent in parallel, and merge the answers.

- [ ] **Step 1: Write the failing tests** (`work-center-jobs.service.test.ts`, real Mongo):
  - three work centers:
    - A has a running job (product with code, name and uom symbol);
    - B has two ended jobs;
    - C has none;
  - A → `running` with every field, `lastEndedAt` null;
  - B → `running` null, `lastEndedAt` = the later `endTime`;
  - C → both null;
  - the read uses one `find` for running jobs (the unique partial index) and one aggregate for the last end per work center. Assert with `profileOperations` from `@mes/testing`: 2 queries on `joborders` whatever the number of ids.
- [ ] **Step 2: Run** `pnpm --filter production-service exec vitest run src/modules/internal/work-center-jobs.service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `findWorkCenterJobs(workCenterIds: string[])` in the service: product and uom are joined with one `find` each over the distinct ids. Add the validators (strict, ObjectId, 1–200, unique) and routes on the internal router only. The job-windows batch reuses the existing bounded scan with `workCenterId: { $in }`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Contract tests.** In `performance.contract.test.ts`: both routes answer the documented shapes, unknown ids get empty entries, 201 ids → 400. In performance's OEE contract stubs, add both routes.
- [ ] **Step 6: Commit**: `feat: read the jobs and job windows of many work centers in one call`.

### Task 3: Work-center batch reads

**Files:**
- Create in `work-center/src/modules/internal/`:
  - `work-centers-batch.{routes,validators,service}.ts`
  - `current-shifts-batch.{routes,validators,service}.ts`
  - `operators-batch.{routes,service}.ts`
  - their tests
- Modify: `work-center/src/core/loaders/express.ts`, `work-center/src/test/contracts/internal-consumers.contract.test.ts`
- Modify in `performance/src/lib/internal-api/`:
  - `work-center.client.ts`: batch snapshot read that serves cached ids from `wc:{id}` and fetches only the misses; `WorkCenterSnapshot` gains `name`; the `wc:{id}` TTL goes from 120 s to 300 s (spec §5).
  - new `shift.client.ts` and `operators.client.ts`

**Interfaces:**
- Produces:
  - `POST /internal/v1/work-centers:batch` `{ ids }` → `{ data: Record<id, WorkCenterSnapshotWire | null> }`, with the same fields as `GET /internal/v1/work-centers/:id`.
  - `POST /internal/v1/work-centers/current-shifts:batch` `{ workCenterIds, at }` → `{ data: Record<id, { shiftId, name, startedAt, endsAt } | null> }`.
    - Uses `getEffectiveSchedule` for the plant-local date and `currentRunningOccurrence` in `PLANT_TIMEZONE`.
    - A shift crossing midnight belongs to the date it started.
  - `POST /internal/v1/operators/active:batch` `{ workCenterIds }` → `{ data: Record<id, Array<{ operatorId, checkedInAt }>> }`, newest first.
  - Clients:
    - `getWorkCentersByIds(ids: string[]): Promise<Record<string, WorkCenterSnapshot | null>>`
    - `getCurrentShifts(ids: string[], at: Date): Promise<Record<string, CurrentShift | null>>`, cached per work center under `shift:v1:{id}` until `endsAt`, at most 300 s
    - `getActiveOperators(ids: string[]): Promise<Record<string, ActiveCheckIn[]>>`
    - The three split a list longer than 200 into chunks of 200, sent in parallel, and merge the answers.

- [ ] **Step 1: Write the failing tests.**
  - Current shifts, real Mongo, `at` fixed:
    - a work center with a default 06:00–14:00 shift at 07:42 Istanbul → that occurrence with `startedAt` `2026-11-23T03:00:00.000Z`;
    - a date exception with another shift → the exception's shift;
    - at 14:00:05 with only that shift → null;
    - a 22:00–06:00 shift at 01:00 → started the previous day.
  - Operators: open check-ins only, newest first, one query for any number of ids.
  - Snapshots: archived ones are still returned; an unknown id → null.
- [ ] **Step 2: Run** `pnpm --filter work-center-service exec vitest run src/modules/internal`. Expected: FAIL.
- [ ] **Step 3: Implement** the three services and routes (internal router only). In performance, implement the three clients:
  - snapshots: cached ids come from `wc:{id}`, misses in one batch call, then written back;
  - shifts: cached per work center;
  - operators: never cached.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Contract tests** for the three routes on the provider side, and stubs on the performance side.
- [ ] **Step 6: Invalidation.** Performance's subscriber already consumes `events.work_center`. Add:
  - `work_center.schedule.changed` → delete `shift:v1:{workCenterId}`;
  - `work_center.shift.updated` / `deleted` → `cacheDelPattern('shift:v1:*')` (these events carry no work center).

  Test with real Redis in a performance contract test: after the event, the next read misses the cache.
- [ ] **Step 7: Commit**: `feat: read snapshots, current shifts and check-ins of many work centers in one call`.

### Task 4: Operator names

**Files:**
- Modify: `user/src/modules/user/user.internal.routes.ts`, `user.service.ts`, `user.validators.ts` and their tests
- Create: `performance/src/lib/internal-api/user.client.ts` and its test
- Modify: `performance/src/jobs/subscribers.ts`

**Interfaces:**
- Produces:
  - `POST /internal/v1/users/names:batch` `{ ids }` (1–500) → `{ data: Record<id, { name, surname } | null> }`
  - `getUserNames(ids: string[]): Promise<Record<string, string | null>>`, returning `"Name Surname"`, cached per id under `user-name:v1:{id}` for 300 s; misses are read in chunks of 500

- [ ] **Step 1: Write the failing tests.**
  - user-service: two users and an unknown id → names, null for the unknown, nothing else in the answer (no email, no roles).
  - performance (real Redis): the second call for the same ids makes no HTTP call; after `user.updated {userId}` that id is read again.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement** the route, the client, and the subscriber line that deletes `user-name:v1:{userId}` beside the existing auth-cache deletion.
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: read the names of many users in one call`.

### Task 5: Stops, state, range and timeline

**Files:**
- Create in `performance/src/modules/monitoring/`:
  - `stops.repository.ts`, `state.ts`, `range.ts`, `timeline.ts`
  - their tests
- Modify: `performance/src/config/index.ts` (add `PLANT_TIMEZONE`, validated like user-service's), `docker-compose.yml` (pass `PLANT_TIMEZONE` to performance), `performance/vitest*.config.ts` env

**Interfaces:**
- Produces:
  - `findMonitoringStops(workCenterIds: string[], at: Date): Promise<Record<string, { unplanned: OpenUnplanned | null; planned: ActivePlanned | null; lastEndedAt: Date | null }>>`
    - Three queries for any number of ids: open unplanned (`endAt: null`), active planned (`status: 'active'`), and one aggregate for the latest stop end per work center.
    - `OpenUnplanned = { unplannedStopId, reasonId, reasonName, source, startAt }`
    - `ActivePlanned = { plannedStopId, reasonId, reasonName, startedAt, plannedEndAt }`
    - Reason names come from the cached reasons.
  - State is derived from the stops first: an open planned or unplanned stop decides it without the job read, so when production does not answer, a work center with an open stop still shows it; only when no stop is open and the job read failed is `state` null with `monitoring.section_unavailable`.
  - `deriveState(input: { planned: ActivePlanned | null; unplanned: OpenUnplanned | null; running: RunningJob | null; lastStopEndedAt: Date | null; lastJobEndedAt: Date | null }, asOf: Date): { value: 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'; since: string | null; asOf: string }`
  - `resolveRange(name: 'currentShift' | 'today' | 'yesterday' | 'last24h', now: Date, shift: CurrentShift | null): { from: Date; to: Date } | null`
    - `to` = now floored to 30 s, except `yesterday`.
    - `today` = plant-local midnight.
    - `yesterday` = the previous plant-local day, from its midnight to today's midnight; it is a closed range (60 s cache).
    - `last24h` = `to − 24 h`.
    - `currentShift` = the shift's `startedAt`, or `null` without a shift.
  - `buildTimeline(range, jobWindows: JobWindow[], stops: NormalizedStop[]): TimelineSegment[]`
    - `TimelineSegment = { kind, from, to, reasonId, jobOrderId }`, contiguous, covering the range exactly.
    - It reuses `normalize()` from `interval-normalizer.ts`, so planned beats unplanned.

- [ ] **Step 1: Write the failing tests.**
  - `state.test.ts`:
    - each of the four states with its `since` (Decision 6);
    - planned and unplanned together → `planned_stop`;
    - running after a stop that ended at 08:12, on a job started at 07:00 → since 08:12;
    - idle with no job ever → since null.
  - `range.test.ts`:
    - 07:42:11 and 07:42:29 → the same `to`;
    - `today` at 01:30 Istanbul → the previous day's 21:00Z;
    - `yesterday` at 01:30 Istanbul on 23 Nov → 21 Nov 21:00Z to 22 Nov 21:00Z;
    - `currentShift` without a shift → null.
  - `timeline.test.ts`:
    - idle 06:00–06:06, running, an unplanned stop with a reason, running, a planned stop, running to now;
    - segments contiguous and in order;
    - their durations sum to the range;
    - an unplanned stop inside a planned one is shown as planned.
  - `stops.repository.test.ts` (real Mongo): 3 queries for 1 and for 50 work centers (`profileOperations`).
- [ ] **Step 2: Run** `pnpm --filter performance-service exec vitest run src/modules/monitoring`. Expected: FAIL.
- [ ] **Step 3: Implement** the four files and the config. `resolveRange` uses `@date-fns/tz` (`TZDate`) for plant midnight, as `@mes/frontend/time` does.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit**: `feat: derive the state, range and timeline of many work centers from batched reads`.

### Task 6: OEE from a preloaded context, cached

**Files:**
- Modify: `performance/src/modules/oee/oee.service.ts`, `oee.validators.ts`, `oee.controller.ts`, `virtual-work-center.ts`, `oee.openapi.ts` (or wherever its path is registered)
- Create: `performance/src/modules/oee/oee.cache.ts` and its test (real Redis, `startRedisTestContainer`)

**Interfaces:**
- Consumes: Task 1 metrics; Task 2 `findJobWindowsBatch`; Task 3 `getWorkCentersByIds`; Task 5 `findMonitoringStops`'s range form (`findStopsForOee` stays).
- Produces:
  - `calculateOee(input: OeeInput, context?: OeeContext): Promise<OeeOutput>`
    - `OeeContext = { workCenter: WorkCenterSnapshot; policy: ResolvedPolicy; nonOeeReasonIds: Set<string>; jobWindows: JobWindow[]; stops: { planned; unplanned; microStopReasonId } }`
    - When given, stage 1 reads nothing.
  - `loadOeeContexts(workCenterIds: string[], range): Promise<Record<string, OeeContext>>`
    - Reads policy and reasons once, job windows through the batch, and stops in one query each for all ids.
  - `cachedOee(workCenterId: string, range: { from: Date; to: Date }, kind: 'named' | 'closed', context?: OeeContext): Promise<OeePublicResponse>`
    - Key `oee:v1:{id}:{fromIso}:{toIso}`.
    - TTL 30 s (named) or 60 s (closed).
    - `cacheWrapDedup`, so concurrent asks calculate once.
    - Logs `oee.calculated` with `fromCache: true` on a hit.
  - A virtual work center is composed from `cachedOee` of each contributor.
  - `GET /oee` accepts `range=currentShift|today|yesterday` instead of `from`/`to` (exactly one of the two forms; otherwise 400 `error.invalid_range`).

- [ ] **Step 1: Write the failing tests.**
  - `oee.cache.test.ts`, real Redis, the clients stubbed at the HTTP boundary as the contract tests do:
    - ten concurrent `cachedOee` for the same key → one calculation;
    - after the TTL (fake timers, or a TTL override for the test) → a second one;
    - a virtual work center of three contributors asked twice → three calculations in total.
  - `oee.service.test.ts`: `calculateOee` with a context makes no stage-1 call.
  - `oee.validators.test.ts`:
    - `range` alone is valid;
    - `from`+`to` alone is valid;
    - both together, or neither, gives 400.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The existing `calculate()` (used by `GET /oee`) goes through `cachedOee`. A named range is resolved with Task 5's `resolveRange`; the shift comes from Task 3's client.
- [ ] **Step 4: Run** the unit tests and `pnpm --filter performance-service test:contract`. Expected: PASS; the existing OEE contract scenarios are unchanged.
- [ ] **Step 5: Commit**: `feat: calculate oee from a preloaded context and cache it per range`.

### Task 7: Production section

**Files:**
- Create: `performance/src/modules/monitoring/production-section.ts` and its test

**Interfaces:**
- Consumes: Task 2 `RunningJob`; Task 5 range and stops; `splitAtStandards`, `countedOutput`, `speedOutput` from `productivity.calc.ts`; `findProductStandardTimelinesBatch`, `findJobOrderRecordsBatch`, `producedSummary`, `speedSummary`.
- Produces: `loadProductionSections(items: Array<{ workCenter: WorkCenterSnapshot; job: RunningJob; range: { from: Date; to: Date }; plannedStops: NormalizedStop[] }>): Promise<Record<string, ProductionSection>>`
  - `ProductionSection = { produced: number; jobProduced: number; expected: number | null; plannedSeconds: number; scrap: number; adjustments: number; good: number; asOf: string }`
  - `plannedSeconds` = the job order's time inside the range, minus the planned stops (unplanned stay in).
  - `expected` is computed per standard segment from `splitAtStandards`.
  - Each work center's result is cached under `monitoring:v1:production:{id}:{jobOrderId}:{fromIso}:{toIso}` for 10 s.
  - Standards and records: one batch call each for all items.
  - Telemetry: one call per tag. The windows must not overlap (the historian clients require it), so a job that started before the range sends [job start, range from) and [range from, now): `produced` is the second, `jobProduced` the sum of both.

- [ ] **Step 1: Write the failing tests.**
  - A count-based job started 2 h ago, inside an 8 h shift that began 4 h ago:
    - 7,200 s in range with a 600 s planned stop gives `plannedSeconds` 6,600;
    - a standard at 40/min gives `expected` 4,400;
    - scrap 140 and adjustments −20 with produced 9,120 give `good` 8,960.
  - The standard changes from 40/min to 60/min halfway → `expected` = the sum of both segments.
  - No valid standard → `expected` null, the rest present.
  - A job that started before the shift → `jobProduced` > `produced`.
  - Downstream calls for 1 and 10 items: standards 1, records 1, telemetry = the number of distinct tags.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit**: `feat: produced against expected for the running job orders of many work centers`.

### Task 8: The monitoring endpoint

**Files:**
- Create in `performance/src/modules/monitoring/`:
  - `monitoring.validators.ts`, `monitoring.routes.ts`, `monitoring.controller.ts`, `monitoring.service.ts`, `monitoring.openapi.ts`
  - their tests
- Modify: `performance/src/core/loaders/express.ts` (public API router only), `docker-compose.yml` (add ``PathPrefix(`/api/v1/monitoring`)`` to the performance router rule), the OpenAPI document registration, `packages/api-client/openapi/performance.json` (emit) and the generated types
- Modify: performance locales (`monitoring.section_unavailable`, `monitoring.no_context`) in every language

**Interfaces:**
- Consumes: every earlier task.
- Produces: `GET /api/v1/monitoring/work-centers?workCenterIds&include&range`, exactly as spec §3.1, with:
  - `operators: Array<{ operatorId, name, checkedInAt }>`
  - `production.jobProduced`
  - `reasonName` on both stops
  - `meta: { range: { name, from?, to? }, serverTime }`
  - `from` and `to` are present when every row shares them (`today`, `last24h`); for `currentShift` they are per row, inside `shift`.

- [ ] **Step 1: Write the failing tests** (`monitoring.service.test.ts`; Mongo real, Redis real, downstream services stubbed at HTTP as the OEE contract test does):
  - Defaults:
    - no `include` → only `state` and `job`;
    - no `workCenterIds` → every visible work center;
    - hidden ids absent;
    - duplicates answered once;
    - a virtual work center is absent, whether asked by id or not;
    - a malformed id → 400;
    - 400 visible work centers and no `workCenterIds` → all 400 answered;
    - an unknown section → 400.
  - Permissions: a caller with `readJobOrders` only, asking `state,job,oee` → `job` present; `state` and `oee` null with `auth.insufficient_permissions` in `errors`.
  - Isolation: the work-center operators stub answers 503 → HTTP 200, `operators` null with `monitoring.section_unavailable`, the others present, one `warn` log.
  - Review Focus 1: no current shift → `shift`, `production`, `oee`, `timeline` null with `monitoring.no_context`; `state`, `job`, `stops`, `operators` present.
  - Batching: downstream calls for `include=state,job,stops,operators` with 1, 10 and 50 work centers are equal (from `withRequestMetrics`).
  - Shared reads: `include=oee,timeline` loads the job windows and the stops once.
  - Logging: one `monitoring.read` line with `sections`, `workCenters`, `downstreamCalls`, `cacheHits`, `cacheMisses`, `sectionsMs`.
  - The wire shape matches spec §3.1's example plus this plan's additions: instants end in `Z`, durations are seconds.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The validators parse CSV into unique arrays.
  - The service, in order:
    1. scope: the visible ids, intersected with the requested ones;
    2. snapshots and shifts once;
    3. ranges per row;
    4. each asked section with `Promise.allSettled` under `timeSection`;
    5. a rejected section → `null` + error + `logger.warn('Monitoring section failed', { event: 'monitoring.section_failed', section, error })`;
    6. one `monitoring.read` log.
  - Routing: no route-level permission; per-section checks use `req.user.permissions` (`*` passes).
  - Register the OpenAPI path, then run `pnpm openapi:emit` and `pnpm --filter @mes/api-client generate`.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat: answer many work centers' live sections in one request`.

### Task 9: OEE series

**Files:**
- Create: `performance/src/modules/oee/oee.series.ts` and its test
- Modify: `oee.routes.ts`, `oee.validators.ts`, `oee.controller.ts`, OpenAPI, emit and generate

**Interfaces:**
- Produces: `GET /api/v1/oee/series?workCenterId&range=currentShift|today|yesterday`.
  - Answers `{ data: { workCenterId, interval: '1h', buckets: Array<OeePublicResponse & { from, to }> } }`.
  - The last bucket may be partial.
  - Physical and virtual work centers: the OEE analysis board lets the user pick either. A virtual work center's buckets are composed per bucket from its contributors' series with `composeFactor`, as `virtual-work-center.ts` composes one result.
  - Buckets are plant-local hours; a range is at most one day, so at most 24 buckets (25 on a day the clocks go back in a zone with summer time).
  - Permission `readOee`; visibility as `GET /oee`.

- [ ] **Step 1: Write the failing tests.**
  - An 8-hour shift → 8 buckets aligned to the hour; `yesterday` → 24 buckets; an unknown `range` or a `from`/`to` → 400.
  - The context is loaded once:
    - stage-1 reads once;
    - standards and records once;
    - one telemetry call per tag carrying every bucket's windows.
  - Each bucket equals `calculateOee` over the same hour, compared field by field.
  - A virtual work center of three contributors: each bucket equals the composition of the contributors' buckets, and each contributor's context is loaded once.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `calculateOeeSeries(workCenterId: string, range: { from: Date; to: Date }, kind: 'named' | 'closed')`, buckets of one plant-local hour.
  - Load the context once.
  - Cut job windows and stops per bucket in memory.
  - Gather every bucket's telemetry windows into one summary call per tag and attribute the results back by window.
  - Cache the whole series for 30 s (`currentShift`, `today`) or 60 s (`yesterday`) under `oee:v1:series:{id}:{fromIso}:{toIso}:1h`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit**: `feat: hourly oee series from one loaded context`.

### Task 10: Acceptance on the real services

**Files:**
- Create: `e2e/src/monitoring/monitoring.e2e.test.ts`
- Modify: `docs/performance/monitoring-baseline.md` (the "After" section), the spec (status Accepted, §9 answered with this plan's decisions, §5's product-name row replaced by Decision 4)

**Interfaces:**
- Consumes: Task 1's e2e support, every endpoint.

- [ ] **Step 1: Write the tests** (spec §8 and §10), with `seedFloor` for 10, 50 and 400 work centers:
  - Downstream calls for `include=state,job,stops,operators`: equal for 1, 10 and 50 work centers, and for 400 only the extra chunks of the internal batches (2 per batch route) (read from the `monitoring.read` log line). The 400 run also records the request duration and the first-request OEE cost for the whole floor in the baseline document.
  - 10 restricted users, each asking the same 10 work centers' `oee` within 30 s: 10 `oee.calculated` lines with `fromCache: false`, not 100.
  - Nobody asking for 60 s: no `oee.calculated` line.
  - Production stopped with `stopService('production')`: HTTP 200; `job` and `production` null with `monitoring.section_unavailable`; `state` present for the work centers with an open stop and null with that error for the others; `stops` and `operators` present. Restart it afterwards.
  - `oee/series` for an 8-hour shift: one `oee.calculated` stage-1 load.
  - Visibility: a user without one of the work centers does not see it.
  - Permissions: a user without `readOee` gets `oee: null` with `auth.insufficient_permissions`.
- [ ] **Step 2: Run** `pnpm test:e2e -- monitoring`. Expected: PASS. Fix the cause of any failure; never loosen an assertion.
- [ ] **Step 3: Record the "After" numbers** beside "Before" in `docs/performance/monitoring-baseline.md`, measured with the same seed and in the same table. Set the duration budgets from the two: no budget is invented without a baseline.
- [ ] **Step 4: Update the spec.** Status Accepted, §9 answered with the Decisions above, §5's product-name row replaced.
- [ ] **Step 5: Run** `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:contract`, `pnpm test:e2e`. Expected: all green.
- [ ] **Step 6: Commit**: `test: measure the monitoring api against the baseline on the real services`.
