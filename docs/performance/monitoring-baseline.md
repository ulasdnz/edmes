# Monitoring Baseline

What serving the monitoring screens costs today, before the monitoring read API changes anything.
The spec ([`monitoring-read-api-design.md`](../superpowers/specs/2026-11-25-monitoring-read-api-design.md),
sections 7 and 8) sets its acceptance checks against these numbers, and its duration budgets are set from
them. The "After" section is filled in when the API is accepted, with the same seed and the same
tables.

All figures are from one machine (Windows 11, Docker Desktop), 28 November 2026, with the services
as Node processes on the e2e harness (`pnpm --filter e2e-tests exec vitest run monitoring/baseline`)
and MongoDB, Redis and Mosquitto as containers of the compose images. Durations vary from run to run
by tens of percent; the counts do not.

**Running the measurements.** Since 29 November 2026 the measurements are an opt-in suite of their own, like
`pnpm test:capacity`: `pnpm test:measure` builds, then runs `e2e/src/**/*.measure.test.ts` with
`e2e/vitest.measure.config.ts`, which starts user, work-center, production, telemetry and performance as containers
built from their Dockerfiles, under their `docker-compose.yml` limits. One file:
`pnpm --filter e2e-tests exec vitest run --config vitest.measure.config.ts monitoring/baseline`. CI does not run it.
`pnpm test:e2e` keeps the functional checks only: the downstream calls being equal at 1, 10 and 50 work centers, ten
users sharing ten passes, no load while nobody asks, the gateway, visibility, permissions and production stopped. The
sections below say which command each table was measured with at the time.

## Before

### Window summaries on a tag with 1,000,000 samples

`pnpm --filter telemetry-service measure:summaries`. One counter tag and one speed tag, 1,000,000
samples each, one per second from 2026-01-01T00:00:00Z (11 days 13 h 46 min), written through the
ingestion pipeline's own sample builder (`telemetry/src/modules/ingestion/sample-builder.ts`); the
counter resets every 100,000 samples (9 resets inside the data). Each window ends at the last
sample. `docsExamined` is the sum over the profiler's entries for the tag's collection.

| Window | Calculation | Duration | Documents read (`docsExamined`) |
|---|---|---|---|
| 1 h | `calculateProducedMulti` | 128 ms | 3,602 |
| 1 h | `calculateSpeedAvgMulti` | 77 ms | 3,602 |
| 8 h | `calculateProducedMulti` | 349 ms | 28,802 |
| 8 h | `calculateSpeedAvgMulti` | 264 ms | 28,802 |
| 7 days | `calculateProducedMulti` | 6,387 ms | 604,802 |
| 7 days | `calculateSpeedAvgMulti` | 5,080 ms | 604,802 |

Every query is an `IXSCAN { occurredAt: 1 }`. The documents read grow linearly with the window
(3,600 samples an hour, plus the two baseline reads), so a 7-day window reads about 60 % of the
tag's samples and takes over 5 s. The spec's target is at most 4 documents per window plus one per
counter reset inside it.

### Cost of one OEE request and of one Live floor refresh

`e2e/src/monitoring/baseline.e2e.test.ts` seeds N physical count-based work centers through the
public API and one virtual work center that composes the first three. Each work center has a
standard, a running job order started 2 h ago (due 6 h ahead), 60 strokes, one closed unplanned
stop with a reason and one closed planned stop. All share one 8-hour shift that started 4 h before
the moment of seeding. The window of every OEE request is that shift's start to the seeding minute
(4 h).

"Downstream calls" are the HTTP requests the performance service made to the other services while
answering, counted per attempt by `performance/src/lib/request-metrics.ts` and read from its
`oee.read` log line. Cache counts are the Redis cache reads of the performance service's
`cacheWrap` and `cacheWrapDedup`.

**One `GET /oee`** (the first requests after seeding; the measurement does not clear caches):

| Work centers seeded | Work center | Duration | Downstream calls | Cache hits / misses |
|---|---|---|---|---|
| 10 | physical | 101 ms | production 3, telemetry 1 | 2 / 2 |
| 10 | virtual (3 contributors) | 114 ms | production 9, telemetry 3, work-center 1 | 11 / 3 |
| 50 | physical | 67 ms | production 3, telemetry 1 | 3 / 1 |
| 50 | virtual | 81 ms | production 9, telemetry 3 | 12 / 2 |
| 400 | physical | 85 ms | production 3, telemetry 1 | 3 / 1 |
| 400 | virtual | 85 ms | production 9, telemetry 3 | 12 / 2 |

A request costs the same at any floor size; the cost per figure is what the floor multiplies.

**One Live floor refresh, per tile as the client does it today**, with a browser's 6 concurrent
connections to one host. Per tile the five requests are:

| Request | Service |
|---|---|
| `GET /api/v1/oee?workCenterId=X&from&to` | performance |
| `GET /api/v1/unplanned-stops?workCenterId=X&state=open` | performance |
| `GET /api/v1/planned-stops?workCenterId=X&status=active` | performance |
| `GET /api/v1/job-orders?workCenterIds=X&runtimeState=running` | production |
| `GET /api/v1/work-centers/X/operators` | work-center |

| Tiles | Requests | Failed | Duration | Downstream calls of the performance service | Cache hits / misses |
|---|---|---|---|---|---|
| 10 | 50 | 0 | 347 ms | production 30, telemetry 10 | 33 / 7 |
| 50 | 250 | 0 | 1,261 ms | production 150, telemetry 50 | 153 / 47 |
| 400 | 2,000 | 0 | 12,358 ms | production 1,200, telemetry 400 | 1,203 / 397 |

The calls grow linearly with the tiles: 3 to production and 1 to telemetry per tile, and the client
sends 5 requests per tile. The raw numbers are in `e2e/logs/<run>/baseline.json`.

### Ingestion capacity (`pnpm test:capacity`)

Defaults: 500 messages/s, 150-byte payloads, a 30-minute telemetry outage. Telemetry and performance
as containers under their compose limits, the broker under its compose limits and queue ceiling.
Run on the same machine, with this task's request counters in the performance image. Passed
(3,037 s).

| Measure | Result |
|---|---|
| Queued messages after the outage | 903,804 (908,500 published while telemetry was disconnected) |
| Broker store | 135,570,928 B (150.0 B per queued message) |
| Broker peak memory | 642 MB docker stats (peak cgroup 1,007 MB) |
| Persistence save | 2.22 s, 256,560,650 B file |
| Telemetry stored the backlog within | 685 s (11 min 25 s) of the restart, 1,338 samples/s |
| Telemetry caught up in | 1,078 s (17 min 58 s) from the reconnect |
| Telemetry peak memory / CPU while it caught up | 93 MB docker stats (RSS peak 143 MiB) / 0.50 cores (peak 0.61) |
| Performance peak memory / CPU while it caught up | 68 MB docker stats / 0.14 cores (peak 0.31) |
| Performance peak lag behind `events.telemetry` | 2,963 entries |
| Counter samples lost | 0 of 1,322,100 |
| Run-mode transitions lost | 0 of 212 (102 in the outage) |
| Dropped-message counter, session-lost logs | 0, 0 |
| Error lines in any service | 0 |

After Tasks 2 and 3 this run is repeated; the result must be no worse.

## After, ingestion

`pnpm test:capacity` repeated after Task 3 (speed samples store `cumArea` and `seq`), same machine and
defaults. Passed (2,712 s). Counter samples and transitions are counted per run, so their totals differ.

| Measure | Before | After Task 3 | Task 13 |
|---|---|---|---|
| Queued messages after the outage | 903,804 (908,500 published) | 902,886 (906,500 published) | 901,010 (909,500 published) |
| Broker store | 135,570,928 B | 136,999,976 B (150.0 B per queued message) | 135,492,028 B (150.0 B) |
| Persistence save | 2.22 s, 256,560,650 B | 0.84 s, 259,263,434 B | 2.85 s, 256,414,418 B |
| Telemetry stored the backlog within | 685 s, 1,338 samples/s | 519 s, 1,710 samples/s | 1,038 s, 882 samples/s |
| Telemetry caught up from the reconnect | 1,078 s | 745 s | 2,363 s |
| Telemetry peak memory (RSS) while it caught up | 93 MB docker stats (143 MiB) | 94 MB docker stats (148 MiB) | 93 MB docker stats (143 MiB) |
| Telemetry peak CPU while it caught up | 0.61 cores | 0.65 cores | 0.67 cores |
| Performance peak memory / CPU | 68 MB / 0.31 cores | 69 MB / 0.33 cores | 70 MB / 0.33 cores |
| Performance peak lag behind `events.telemetry` | 2,963 entries | 4,324 entries | 4,589 entries |
| Counter samples lost | 0 of 1,322,100 | 0 of 1,170,450 | 0 of 1,901,250 |
| Run-mode transitions lost | 0 of 212 | 0 of 194 | 0 of 284 |
| Dropped-message counter, session-lost logs | 0, 0 | 0, 0 | 0, 0 |
| Error lines in any service | 0 | 0 | 0 |

The run was not repeated for a spread, so the differences between the two columns are one run each.

The Task 13 column is `pnpm test:capacity` on 29 November 2026 (passed, 4,319 s), with the ingestion code unchanged since
Task 3. When it ended, the machine was on battery at 4 % charge, and Windows slows the CPU on battery. Telemetry, held
at its 0.5-core limit, stored half as many samples a second, and the plant kept publishing while it caught up, so more
samples were counted. Nothing was lost, but the drain times are not a result for the code; the run should be repeated
on mains power.

## After

Measured on the same machine on 29 November 2026, with the same seed: `e2e/src/monitoring/monitoring.e2e.test.ts`
(`pnpm --filter e2e-tests exec vitest run monitoring/monitoring`) seeds 10, 50 and 400 work centers with `seedFloor`
in that order, as the baseline did, so the plant holds 460 work centers at the 400 step. Every request carries a trace
id, and its figures come from its own `monitoring.read` or `oee.read` line. The raw numbers are in
`e2e/logs/<run>/monitoring.json`.

The tables give run 5, the final code with every test passing. Run 2 was 25 to 60 % faster throughout (the Live floor
at 400 work centers, cold: 880 ms against 1,417 ms), which is the spread to read the durations with.

- **GET /oee** is measured as Before: the first request after seeding, over the shift's start to the seeding minute.
- **Cold** monitoring requests come after a first request filled the five-minute caches (snapshots, shifts, policy)
  and every pass was dropped from Redis: the first request after a 30-second boundary, with the previous shift's passes
  expired too.
- **Warm** is the same request again within the same 30 seconds.

### Window summaries on a tag with 1,000,000 samples

`pnpm --filter telemetry-service measure:summaries`, same data as Before.

| Window | Calculation | Duration Before | After | Documents read Before | After | Limit |
|---|---|---|---|---|---|---|
| 1 h | `calculateProducedMulti` | 128 ms | 88 ms | 3,602 | 2 | 4 |
| 1 h | `calculateSpeedAvgMulti` | 77 ms | 41 ms | 3,602 | 2 | 4 |
| 8 h | `calculateProducedMulti` | 349 ms | 40 ms | 28,802 | 2 | 4 |
| 8 h | `calculateSpeedAvgMulti` | 264 ms | 34 ms | 28,802 | 2 | 4 |
| 7 days | `calculateProducedMulti` | 6,387 ms | 36 ms | 604,802 | 8 | 10 (6 resets) |
| 7 days | `calculateSpeedAvgMulti` | 5,080 ms | 33 ms | 604,802 | 2 | 4 |

The documents read no longer depend on the window: 2 per window, plus one per counter reset inside it. Each calculation
is now one aggregate on the database, which the profiler files under `$cmd.aggregate`. The script reads that and the
tag's collection, and exits with 1 when the profiler saw no read or a window read more than the limit (4, plus one per
reset).

### One GET /oee

The cache counts compare like with like. Before counted the snapshot, policy and shift keys, and so does "other keys".
The pass keys came with the pass cache and are given apart: one per work center the request reads, counted once per key.
A missed pass key is a computed pass. The virtual work center's first contributor reads the pass the physical request
had just computed. Over this past `from`/`to`, GET /oee loads the full pass and keeps it 60 s.

| Work centers seeded | Work center | Duration Before | After | Downstream calls Before | After | Cache hits / misses Before | After, other keys | After, pass keys |
|---|---|---|---|---|---|---|---|---|
| 10 | physical | 101 ms | 66 ms | production 3, telemetry 1 | production 4, telemetry 1 | 2 / 2 | 2 / 2 | 0 / 1 |
| 10 | virtual (3 contributors) | 114 ms | 45 ms | production 9, telemetry 3, work-center 1 | production 4, telemetry 1 | 11 / 3 | 8 / 2 | 1 / 2 |
| 50 | physical | 67 ms | 40 ms | production 3, telemetry 1 | production 4, telemetry 1 | 3 / 1 | 3 / 1 | 0 / 1 |
| 50 | virtual | 81 ms | 36 ms | production 9, telemetry 3 | production 4, telemetry 1 | 12 / 2 | 8 / 2 | 1 / 2 |
| 400 | physical | 85 ms | 55 ms | production 3, telemetry 1 | production 4, telemetry 1 | 3 / 1 | 3 / 1 | 0 / 1 |
| 400 | virtual | 85 ms | 43 ms | production 9, telemetry 3 | production 4, telemetry 1 | 12 / 2 | 8 / 2 | 1 / 2 |

The virtual work center's contributors share one load, so it costs what a physical one costs.

### One Live floor refresh

After, the Live floor sends one request: `GET /api/v1/monitoring/work-centers?include=state,job,production,oee,operators`,
from a user who has exactly the floor's work centers, so the default scope is the floor. Before, 2 of each tile's 5
requests went to production and work-center directly and are not in the performance service's calls. After, the single
request reads the running jobs and check-ins itself, so they are in its calls.

| Tiles | Requests Before | After | Duration Before | After, cold | After, warm | Downstream calls Before | After, cold | Cache hits / misses Before | After, cold, other keys | Passes computed, cold |
|---|---|---|---|---|---|---|---|---|---|---|
| 10 | 50 | 1 | 347 ms | 107 ms | 29 ms | production 30, telemetry 10 | work-center 1, production 5, telemetry 1 | 33 / 7 | 51 / 0 | 10 |
| 50 | 250 | 1 | 1,261 ms | 196 ms | 17 ms | production 150, telemetry 50 | work-center 1, production 5, telemetry 1 | 153 / 47 | 251 / 0 | 50 |
| 400 | 2,000 | 1 | 12,358 ms | 1,417 ms | 110 ms | production 1,200, telemetry 400 | work-center 2, production 8, telemetry 2 | 1,203 / 397 | 2,001 / 0 | 400 |

The first request after seeding, with the five-minute caches as seeding left them, took 103 ms, 254 ms and 1,927 ms.
A warm request computes no pass: its calls are the live reads (running jobs, check-ins).

### Downstream calls of each monitoring endpoint

Cold, from each request's `monitoring.read` line, as work-center / production / telemetry / user calls:

| Request | 1 work center | 10 | 50 | 400 |
|---|---|---|---|---|
| `monitoring/work-centers`, all ten sections | 1 / 7 / 2 / 0 | 1 / 7 / 2 / 0 | 1 / 7 / 2 / 0 | 2 / 12 / 6 / 0 |
| `monitoring/plant` (a plant of 10, 60 and 460) | | 0 / 7 / 1 / 0 | 0 / 7 / 1 / 0 | 0 / 17 / 3 / 0 |
| `monitoring/production?range=currentShift` (same plant) | | 0 / 4 / 1 / 0 | 0 / 4 / 1 / 0 | 0 / 8 / 3 / 0 |

- The calls are equal at 1, 10 and 50 work centers.
- At 400 only the internal batches' chunks are added: 200 work centers or tags a call, and the device statuses read two
  tags a work center, so 800 tags at 400.
- The test asserts equality while every batch fits in one call. Beyond that it asserts, per service, at least the
  smaller count and at most ceil(2n / 200) times it.
- The plant figures cover the whole plant, so their columns are the plant's size.
- No snapshot or shift call: the five-minute cache held them. No user call: no operator was checked in, so no name to
  resolve.

### The Overview at 400 work centers

The Overview's four requests (spec section 6) did not exist before, so they have no Before figure. The caller has the
400 work centers of the floor; the plant has 460. Request 2 starts when request 1 has answered, beside requests 3 and 4.

| Request | Cold | Warm | Passes computed, cold | Downstream calls, cold |
|---|---|---|---|---|
| 1. `work-centers?include=state,stops` (400 rows) | 523 ms | 167 ms | 0 | production 2 |
| 2. `work-centers?workCenterIds=<the 8 most urgent>&include=job,production,oee,oeePrevious,timeline,operators,signal` | 1,770 ms | 22 ms | 0, it waited for request 3's | work-center 1, production 1, telemetry 1 |
| 3. `plant` | 2,291 ms | 157 ms | 920 | production 17, telemetry 3 |
| 4. `production?range=currentShift` | 2,411 ms | 107 ms | 460 | production 8, telemetry 3 |
| The load, from the first request to the last answer | 2,413 ms | 190 ms | | |

In run 2 the cold load took 1,264 ms and the warm one 93 ms.

### Passes shared and computed on demand

- Ten users with the same 10 work centers asked for their `oee` at once: 10 passes in all. One request computed them,
  and the nine others waited for it. Each answered in 149 to 179 ms.
- Nobody asked for 60 seconds: no `oee.loaded` line.

### Redis memory of the cached passes

What Redis held after the Overview's cold load at 400 (a plant of 460), about 4 hours into an 8-hour shift: the memory
Redis reports for the keys (`MEMORY USAGE`) and the length of their JSON.

| Pass | `summary` | `timeline` | `buckets` | `detail` | All four | A work center |
|---|---|---|---|---|---|---|
| `full`, current shift | 386,400 B | 504,160 B | 3,389,280 B | 504,160 B | 4,784,000 B (JSON 4,095,800 B) | 10,400 B |
| `full`, previous shift | 298,080 B | 150,880 B | 95,680 B | 445,280 B | 989,920 B (JSON 561,660 B) | 2,152 B |
| `production`, current shift (24 steps) | 283,360 B | 110,400 B | 1,289,440 B | 110,400 B | 1,793,600 B (JSON 1,323,710 B) | 3,899 B |
| All | | | | | 7,567,520 B (7.2 MiB) | 16,451 B |

The current shift's `buckets` hold one hour each and had 5 so far. At the shift's end they are about twice as large,
as Task 10 measured (9,132 B of JSON for 8 buckets), so these passes stay near 11 MB for 460 work centers. Redis runs
with `--maxmemory 1gb`.

### Duration budgets

Four runs measured the same requests, each with a plant of 460 work centers at the 400 step:
- run 2 and run 5 of `monitoring/monitoring`;
- the run of the three monitoring files (`vitest run monitoring`);
- the full `pnpm test:e2e`.

They differ by up to 1.8 times on the 400-tile Live floor request (cold: 880 ms to 1,583 ms), and by up to 3 times
on the figures under 150 ms. A budget is twice the slowest of the four, rounded up to two significant figures. It leaves room for that spread, and a return to the
per-tile cost breaks it. Only measures with a Before figure get one.

| Measure | Before | After, slowest run | Budget |
|---|---|---|---|
| Live floor, 10 tiles, cold | 347 ms | 137 ms | 280 ms |
| Live floor, 10 tiles, warm | | 33 ms | 66 ms |
| Live floor, 50 tiles, cold | 1,261 ms | 402 ms | 810 ms |
| Live floor, 50 tiles, warm | | 45 ms | 90 ms |
| Live floor, 400 tiles, cold | 12,358 ms | 1,583 ms | 3,200 ms |
| Live floor, 400 tiles, warm | | 113 ms | 230 ms |
| One GET /oee over a past `from`/`to`, any floor, physical or virtual | 67 to 114 ms | 113 ms | 230 ms |

- GET /oee now loads the full pass, hourly figures included, so one request costs what it cost Before. Its gain is
  that a floor shares its passes.
- The Overview has no Before figure, so it gets no budget. Its cold load at 400 work centers took 1,264 ms, 2,413 ms,
  2,553 ms and 1,787 ms in the four runs; the warm load took 93 ms to 215 ms.
