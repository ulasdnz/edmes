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

| Measure | Before | After Task 3 | Task 13 | Final review, mains |
|---|---|---|---|---|
| Queued messages after the outage | 903,804 (908,500 published) | 902,886 (906,500 published) | 901,010 (909,500 published) | 902,500 (906,500 published) |
| Broker store | 135,570,928 B | 136,999,976 B (150.0 B per queued message) | 135,492,028 B (150.0 B) | 135,375,328 B (150.0 B) |
| Persistence save | 2.22 s, 256,560,650 B | 0.84 s, 259,263,434 B | 2.85 s, 256,414,418 B | 1.66 s, 256,052,228 B |
| Telemetry stored the backlog within | 685 s, 1,338 samples/s | 519 s, 1,710 samples/s | 1,038 s, 882 samples/s | 662 s, 1,382 samples/s |
| Telemetry caught up from the reconnect | 1,078 s | 745 s | 2,363 s | 1,021 s |
| Telemetry peak memory (RSS) while it caught up | 93 MB docker stats (143 MiB) | 94 MB docker stats (148 MiB) | 93 MB docker stats (143 MiB) | 93 MB docker stats (145 MiB) |
| Telemetry peak CPU while it caught up | 0.61 cores | 0.65 cores | 0.67 cores | 0.63 cores |
| Performance peak memory / CPU | 68 MB / 0.31 cores | 69 MB / 0.33 cores | 70 MB / 0.33 cores | 70 MB / 0.37 cores |
| Performance peak lag behind `events.telemetry` | 2,963 entries | 4,324 entries | 4,589 entries | 2,957 entries |
| Counter samples lost | 0 of 1,322,100 | 0 of 1,170,450 | 0 of 1,901,250 | 0 of 1,295,100 |
| Run-mode transitions lost | 0 of 212 | 0 of 194 | 0 of 284 | 0 of 208 |
| Dropped-message counter, session-lost logs | 0, 0 | 0, 0 | 0, 0 | 0, 0 |
| Error lines in any service | 0 | 0 | 0 | 0 |

The run was not repeated for a spread, so the differences between the two columns are one run each.

The Task 13 column is `pnpm test:capacity` on 29 November 2026 (passed, 4,319 s), with the ingestion code unchanged since
Task 3. When it ended, the machine was on battery at 4 % charge, and Windows slows the CPU on battery. Telemetry, held
at its 0.5-core limit, stored half as many samples a second, and the plant kept publishing while it caught up, so more
samples were counted. Nothing was lost, but the drain times are not a result for the code; the run should be repeated
on mains power.

The final review column is that repeat: `pnpm test:capacity` on 29 November 2026 at the branch head, on mains power, in a
checkout outside OneDrive (passed, 2,965 s). The ingestion code is still unchanged since Task 3. Against Task 3's run,
telemetry stored the backlog 28 % slower (19 % fewer samples a second) and caught up 37 % later; against Before, it was
3 % and 5 % faster. No run was repeated, so this machine's spread between runs is not known.

## After, measured without limits

**Measured without limits:** the services ran as plain Node processes with up to a full core each and no memory
limit, over the thin seed below (one job order per work center). The numbers under compose limits over 30 days of
history are in [After, under compose limits](#after-under-compose-limits); they replace these budgets.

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

### Duration budgets, measured without limits (replaced)

These budgets were set without limits and are replaced by those of
[After, under compose limits](#after-under-compose-limits). Four runs measured the same requests, each with a plant
of 460 work centers at the 400 step:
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

## After, under compose limits

Measured on 29 November 2026 on the same machine, on AC power, with
`pnpm --filter e2e-tests exec vitest run --config vitest.measure.config.ts monitoring/monitoring`
(`e2e/src/monitoring/monitoring.measure.test.ts`). User, work-center, production, telemetry and performance ran as
containers built from their Dockerfiles under their `docker-compose.yml` limits (0.5 CPU and 512 MB each), over the
plant and history below. Each request carries a trace id; its duration, calls, passes, the longest the event loop was
held (`eventLoopDelayMaxMs`) and each service's slowest call (`downstreamMaxMs`) come from its own `monitoring.read` or
`oee.read` line. The raw numbers are in `e2e/logs/<run>/monitoring-measure.json`.

- **Code:** chunked loads (585ac4d). The per-call deadlines added after these runs (bc5ba18) change no duration unless
  they fire; a check run on that code (C1) answered every request without a section error.
- **Conditions:** the worktree sits in a OneDrive folder, and OneDrive's sync used about one core throughout; Teams
  used a third of one. Run A1 was about twice as slow as the other three in everything, seeding through the API
  included, so the spread between runs is mostly the machine's. The budgets follow the rule, so A1 sets them.
- **First** is the first request after seeding, which fills the five-minute caches; **cold** follows a dropped pass
  cache at the start of a 30-second window; **warm** repeats it within the window. A `last30Days` cold load takes longer
  than a live pass's 30 s lifetime, so its "warm" request computes everything again.

### The plant and its history

`e2e/src/support/seed-history.ts`, a plant of 460 physical work centers (one in five speed-based) over 30 days, plus
one day for the first day's previous shift:

| What | Per work center | Plant, 30 days |
|---|---|---|
| Shifts | three of 8 hours, every day | 3 shift definitions |
| Job orders | two a shift after a 10-minute changeover, two products | 83,720 |
| Planned breaks | one of 30 minutes a shift | 41,906 (with the active stops now) |
| Unplanned stops | 3 minutes in every 30 of job time, the load model of `docs/operations/mqtt-broker-capacity.md`; a third without a reason, a third with an OEE reason, a third with a non-OEE one | 582,406 |
| Scrap entries | two a job order, one OEE reason and one non-OEE | 166,520 |
| Adjustments | one an ended job order | 83,260 |
| Counter or speed samples | a reading a minute over the job windows, stored when it changed, as ingestion does; the counter is zeroed in every job order | 15.9 M |
| Operators | one checked in for every four machines | 115 |

Shifts, work centers, tags, standards, operators and check-ins go through the public API (24 to 50 s); the history is
written into the services' databases with every field their schemas give (98 to 133 s), and the seed checks
telemetry's own count for one job order against the counter it wrote. Density does not change the documents a window
summary reads (2 a window plus 1 a reset, by index seeks); it changes the index size (1 Hz is 60 times the entries) and
whether old leaf pages are cached, so cold-disk reads of 30-day-old windows are not measured here.

### Durations

Four runs, A1 to A4 (`.superpowers/.../runs/final-fix-item7-runA*`), plant 460:

| Request | Phase | A1 | A2 | A3 | A4 | Slowest | Longest event-loop hold |
|---|---|---|---|---|---|---|---|
| Live floor, 10 tiles | first | 229 ms | 353 ms | 279 ms | 244 ms | 353 ms | 41 ms |
| | cold | 406 ms | 147 ms | 144 ms | 144 ms | 406 ms | 55 ms |
| | warm | 298 ms | 14 ms | 11 ms | 53 ms | 298 ms | 110 ms |
| Live floor, 50 tiles | first | 1,494 ms | 790 ms | 2,390 ms | 774 ms | 2,390 ms | 201 ms |
| | cold | 1,560 ms | 385 ms | 597 ms | 502 ms | 1,560 ms | 59 ms |
| | warm | 19 ms | 14 ms | 73 ms | 14 ms | 73 ms | 0 ms |
| Live floor, 400 tiles | first | 12,304 ms | 4,967 ms | 10,355 ms | 5,075 ms | 12,304 ms | 1,103 ms |
| | cold | 9,437 ms | 4,175 ms | 4,192 ms | 4,115 ms | 9,437 ms | 1,293 ms |
| | warm | 507 ms | 288 ms | 185 ms | 378 ms | 507 ms | 107 ms |
| Overview, its four requests at 400 | first | 16,864 ms | 8,672 ms | 8,394 ms | 8,489 ms | 16,864 ms | 1,191 ms |
| | cold | 21,178 ms | 11,082 ms | 11,488 ms | 11,011 ms | 21,178 ms | 1,319 ms |
| | warm | 673 ms | 513 ms | 524 ms | 452 ms | 673 ms | 289 ms |
| `production?range=currentShift` | cold | 7,284 ms | 3,768 ms | 3,799 ms | 3,708 ms | 7,284 ms | 238 ms |
| | warm | 85 ms | 24 ms | 99 ms | 96 ms | 99 ms | 0 ms |
| `production?range=today` | cold | 11,753 ms | 5,073 ms | 5,018 ms | 5,016 ms | 11,753 ms | 1,126 ms |
| | warm | 194 ms | 94 ms | 22 ms | 83 ms | 194 ms | 0 ms |
| `production?range=last7Days` | first | 30,393 ms | 14,081 ms | 13,706 ms | 13,308 ms | 30,393 ms | 3,301 ms |
| | cold | 21,417 ms | 12,688 ms | 13,003 ms | 13,599 ms | 21,417 ms | 1,311 ms |
| | warm | 591 ms | 272 ms | 389 ms | 394 ms | 591 ms | 19 ms |
| `production?range=last30Days` | first | 106,719 ms | 53,212 ms | 54,537 ms | 52,602 ms | 106,719 ms | 4,844 ms |
| | cold | 90,017 ms | 53,497 ms | 53,999 ms | 52,618 ms | 90,017 ms | 2,827 ms |
| | "warm" (computed again) | 101,765 ms | 52,512 ms | 52,578 ms | 52,392 ms | 101,765 ms | 4,438 ms |
| GET /oee over the past day (3 shifts), physical | first | 296 ms | 57 ms | 31 ms | 48 ms | 296 ms | 37 ms |
| | cold | 169 ms | 115 ms | 24 ms | 27 ms | 169 ms | 83 ms |
| GET /oee over the past day, virtual (3 contributors) | first | 83 ms | 38 ms | 38 ms | 40 ms | 83 ms | 48 ms |
| | cold | 99 ms | 32 ms | 32 ms | 31 ms | 99 ms | 16 ms |

The Overview's cold rows request (the 8 most urgent) waits for the plant request's 920 in-flight passes, so its
duration is the plant's: 9.2 to 18.6 s. The records stage (production's job order records and standards) is the
largest part of every long load; telemetry's summaries come next.

### Downstream calls, cold

| Request | Production | Telemetry | Work-center |
|---|---|---|---|
| Live floor, 10 and 50 tiles | 5 | 1 | 1 |
| Live floor, 400 tiles | 10 | 2 | 2 |
| `production?range=currentShift` | 10 | 3 | 0 to 1 |
| `production?range=today` | 18 | 3 | 0 to 2 |
| `production?range=last7Days` | 84 | 3 | 3 to 4 |
| `production?range=last30Days` (four chunks) | 342 | 4 | 0 to 1 |

The calls at 10 and 50 are equal; beyond, only batch chunks are added. The long ranges' calls follow their job orders
(production's batch routes take 500 job orders a call), not their work centers.

### Memory, and the chunked loads

- One unchunked `last30Days` load over 230 work centers (6,843.5 work center-days) raised the performance heap from
  48 MB to 185 MB, 0.0200 MB a work center-day (`final-fix-chunk-heap230`); at 460 such a load ran the service out of
  its heap (run 1). Node gives a process in the 512 MB container a 268.0 MB heap.
- A load is now cut into chunks of at most 3,800 work center-days (spec section 5), so `last30Days` at 460 is three
  loads of about 3,780 and one of about 2,350; `today` and `last7Days` stay one load. A chunk that started from a clean
  heap took it from 45 MB to 122 to 124 MB; the highest heap seen at a chunk's end, garbage not yet collected included,
  was 140 to 143 MB.
- Performance peak RSS 273 to 289 MB, cgroup peak 216 to 233 MB, of 512 MB.
- Production held the four chunks' calls; in an unchunked 230-work-center run it was once killed by its cgroup
  (exit 137) while performance sent it 168 batch calls at once.
- Redis after the Overview's cold load: 11.6 to 12.0 MB for the cached passes (JSON 9.3 to 9.5 MB).

### Event-loop holds, and a yield between passes

The load yields between chunks. A yield between every two passes as well was measured in five more runs (B1 to B5,
`final-fix-item8-runB*`; B3's first try was cut by the machine going to sleep and is not counted):

| Run | Live floor 400, cold | Overview cold | `last7Days` cold | `last30Days` cold | Longest hold, any request |
|---|---|---|---|---|---|
| A1 | 9,437 ms / held 1,293 ms | 21,178 / 1,319 | 21,417 / 1,223 | 90,017 / 2,827 | 4,844 ms |
| A2 | 4,175 / 605 | 11,082 / 937 | 12,688 / 1,311 | 53,497 / 1,548 | 1,650 |
| A3 | 4,192 / 368 | 11,488 / 795 | 13,003 / 990 | 53,999 / 1,774 | 1,774 |
| A4 | 4,115 / 541 | 11,011 / 867 | 13,599 / 1,029 | 52,618 / 1,745 | 1,745 |
| B1 | 9,394 / 696 | 29,801 / 1,364 | 22,300 / 1,980 | 118,702 / 2,682 | 2,710 |
| B2 | 11,829 / 665 | 24,436 / 807 | 28,331 / 2,267 | 59,958 / 1,071 | 2,282 |
| B3 | 6,854 / 393 | 18,245 / 809 | 13,753 / 508 | 66,141 / 1,180 | 1,623 |
| B4 | 4,444 / 220 | 11,739 / 314 | 13,835 / 543 | 55,249 / 989 | 1,052 |
| B5 | 4,483 / 305 | 12,983 / 483 | 14,900 / 965 | 71,293 / 1,231 | 1,231 |

In the comparable runs the yield cut the holds by a third to a half, but every B run took longer than the fast A runs:
the Live floor at 400, cold, took 4,444 and 4,483 ms in B's fastest runs against 4,115 to 4,192 ms in all three fast A
runs, and `last30Days` 55 to 71 s against 52.6 to 54.0 s. That is a measurable increase, so the yield between passes
was not kept; the yield between chunks was. The holds left are not only the passes' computation: the load builds every
request's telemetry windows in one loop, and parses and writes multi-megabyte batch answers and cache parts.

### Slowest calls, and the deadlines

| Service | Slowest call, A1 / A2 / A3 / A4 | Deadline (twice the slowest, two figures) |
|---|---|---|
| production | 15,260 / 7,371 / 7,248 / 6,937 ms | 31,000 ms |
| telemetry | 10,307 / 4,097 / 4,493 / 4,100 ms | 21,000 ms |
| work-center | 1,192 / 390 / 1,005 / 297 ms | 2,400 ms |
| user | 13 / 87 / 83 / 94 ms | 190 ms |

The B runs' slowest calls (production 15,722 ms, telemetry 9,098 ms, work-center 1,810 ms, user 101 ms) all fall within
these deadlines. They were resized with the screens open together ("The call deadlines with the screens open
together", below).

### Duration budgets

A budget is twice the slowest of the four runs, rounded up to two significant figures, for the measures with a Before
figure:

| Measure | Before (per-tile requests) | Slowest of A1 to A4 | Budget |
|---|---|---|---|
| Live floor, 10 tiles, cold | 347 ms | 406 ms | 820 ms |
| Live floor, 10 tiles, warm | | 298 ms | 600 ms |
| Live floor, 50 tiles, cold | 1,261 ms | 1,560 ms | 3,200 ms |
| Live floor, 50 tiles, warm | | 73 ms | 150 ms |
| Live floor, 400 tiles, cold | 12,358 ms | 9,437 ms | 19,000 ms |
| Live floor, 400 tiles, warm | | 507 ms | 1,100 ms |
| One GET /oee over a past `from`/`to` (the first request) | 67 to 114 ms | 296 ms | 600 ms |

The Before figures were measured without limits on the thin seed, so they compare with the earlier "After" tables,
not with these. The Overview and the chart's ranges have no Before figure and get no budget; their numbers are above.

## Requests at once, under compose limits

Measured on 30 November 2026 with `pnpm --filter e2e-tests test:concurrent` (`e2e/vitest.concurrent.config.ts`,
`e2e/src/monitoring/concurrent.measure.test.ts`; the first run below used the measure config, before the file got
its own), on the same harness, plant and history as above (460 work centers, 30 days; seeded 83,720 job orders,
582,406 unplanned stops, 15.9 M samples). In these runs only, production logs every request it answers
(`httpLogServices`), which gives the batch calls it held at once, and performance runs with `--trace-gc`
(`traceGcServices`), which gives its heap after each full garbage collection; the measure config that sets spec
section 8's budgets runs without either. The raw numbers are in `e2e/logs/<run>/concurrent-measure.json`.

**Scenarios.** Every request starts cold: five-minute caches filled, passes dropped.
- Two `last30Days` requests are sent 3 s before and 1 s after a 30-second boundary, so they share no pass; a third
  goes 1 s after the next boundary.
- (c) sends the second `last30Days` together with a `last7Days`, the Live floor at 400 and, since the lane, the
  Overview's own four requests (urgency rows, the 8 most urgent rows, the plant card, the chart at `currentShift`) and
  its chart switched to `today`.
- (c′) repeats (c) while 50 machines publish 10 tags a second each at QoS 1 (500 messages a second, the capacity
  suite's load model) to tags bound to no work center, so the plant stays 460.
- Since the lane follows the pass, (c) and (c′) also send two `GET /oee` for the Live floor's first work center: its
  current shift, sent just before the Live floor so that its pass is likely the one the Live floor shares, and a
  `from`/`to` from the previous shift's start to now, a history load with a current part.

### With the lane following the pass, on mains power

Measured on 1 December 2026, 13:23 to 13:35 UTC, code 4465888 (a pass's lane follows its period, spec section 5:
7750cef; the commits after it change only docs), on mains power throughout (`Win32_Battery` status 2, read every
30 s), with `-t "\(c\)"`: the seed, then (c) and (c′), nothing else, under the shared measurement lock. The run's
side log lists every container and every other session's vitest process every 30 s:
- the only containers were the harness's own;
- no other test ran during (c);
- during most of (c′) (13:32:00 to 13:34:46) another session ran three to five vitest processes that started no
  container.

The raw numbers and service logs are kept with the run (`concurrent-measure.json`, run `2026-12-01T13-23-23-310Z`).
Two earlier attempts that day are discarded:
- 12:29 to 12:47 ran beside a 16-container demo stack outside the lock;
- 13:05 to 13:14 died in the seed on a reused keep-alive connection to work-center, with another session's unit
  suite running beside it.

**What it measures.** Before, `GET /oee` and `/oee/series` for the current shift loaded their passes as history, so
they waited behind the long loads' chunks. They share their keys with the Live floor, so a Live floor request that
found such a pass in flight waited with them (Ruling 47's residual). Now every current-shift pass loads in the lane,
whoever asks for it.

| Scenario | `GET /oee` current shift | Live floor 400 | `GET /oee` previous shift's start to now | Long loads and the Overview | Weight held at once, max: all / history | Heap after a full GC, max | Exits |
|---|---|---|---|---|---|---|---|
| (c) | 2.2 s; computed its pass, load started 0.24 s after the request | 15.6 s; shared that pass, its own 399 started 0.25 s after the request | 44.6 s; its load started 37.8 s after the request | `last30Days` 178.5, 186.4 s; `last7Days` 58.5 s; Overview 50.3 s (its chart at `currentShift` 16.1 s); chart `today` 52.8 s | 3,798 / 3,651 | 129.2 MB | none |
| (c′) | 13.6 s; shared the plant card's current-shift passes, whose load started within 0.8 s of the request | 13.7 s; shared the same passes | 43.9 s; its load started 39.0 s after the request | `last30Days` 195.7, 207.7 s; `last7Days` 73.4 s; Overview 62.1 s (its chart at `currentShift` 12.1 s); chart `today` 68.2 s | 3,781 / 3,622 | 130.0 MB | none |

- **The lane holds for `GET /oee`.** Its current-shift pass never waited for weight.
  - In (c) it was the first to ask for its work center's pass and loaded it alone (0.17 work center-day) in 2.0 s,
    beside the first `last30Days`'s history chunk of 3,651. The Live floor, arriving after it, shared it.
  - In (c′) the plant card's current-shift load had started first, and both shared it. The two plant-wide
    current-shift loads (the plant card's and the chart's) took 11.0 and 11.9 s.
- **The Live floor's passes** were loading within 0.8 s of its request in both (its own load in (c), the plant card's
  in (c′)). It answered within spec section 8's 19,000 ms cold budget, in 15.6 and 13.7 s.
- **A request reaching back waits for history's room.** The `from`/`to` from the previous shift's start (12 hours, 0.5
  work center-day) is a history load (spec section 5).
  - It waited 37.8 and 39.0 s for room, behind the second `last30Days`'s first chunk, then loaded in 6.8 and 4.9 s.
  - Only its own request waited: its key is no current-shift reader's.
- **Totals.**
  - All loads at once stayed within the 3,800 bound (3,798 and 3,781).
  - History held at most 3,651 in (c), above its 3,646.7. The first chunks of both `last30Days` (3,651.35 and
    3,651.39) were cut while only the warm-up Live floor's 400 shifts were known, before the plant card read the
    other 60. That is the limit spec section 5 states, as in the second run below.
- **Memory and exits.** The heap after a full GC peaked at 129.2 MB in (c) and 130.0 MB in (c′), within the bound's
  134 MB. Performance's peak RSS was 307 MB, production's 232 MB; no container exited.
- **Slowest calls.** Production's slowest call was 14.6 and 17.1 s, telemetry's 9.7 and 8.3 s. Telemetry stored all 260
  seconds of the first counter while ingesting.

### With the current shift's lane, on mains power

Measured on 30 November 2026, code 821c42d (the lane, owner 2026-11-30, spec section 5), on mains power throughout.
The runs are `final-fix3-remeasure-concurrent`, then `final-fix3-remeasure-c-again`, a second run of (c) and (c′).

**Conditions.**
- One cold `last30Days` alone took 105.4 s here, and 78.6 s in the measure config's run that followed. A2 to A4 took
  52.6 to 54.0 s, so this machine ran slower than then, on mains too.
- Another session's load-test containers ran on the same Docker VM from 12:11 to 12:28 UTC, during the reference,
  (a), (b) and (c) of the first run, at about half a core. None ran during (c′) or the second run.
- Durations compare within these runs.

**Reserve and history budget.** With every work center's 8-hour shift read, the reserve is 460 × 8 ÷ 24 = 153.3 work
center-days, so history may hold 3,646.7.

**First run:**

| Scenario | Durations (client) | Weight held at once, max: all / history | Heap at a load's start / end (`oee.loaded`), max | Heap after a full GC, max | Performance peak RSS | Production peak RSS / calls in flight | Exits |
|---|---|---|---|---|---|---|---|
| Reference: one `last30Days` | 105.4 s | 3,645 / 3,645 | 129 / 123 MB | 119.8 MB | 260 MB | 220 MB / 73 | none |
| (a) two `last30Days` | 192.0, 206.4 s | 3,645 / 3,645 | 135 / 131 MB | 125.6 MB | 260 MB | 193 MB / 38 | none |
| (b) three `last30Days` | 232.4, 267.9, 257.1 s | 3,646 / 3,646 | 140 / 140 MB | **134.6 MB** | 276 MB | 194 MB / 51 | none |
| (c) | `last30Days` 184.7, 197.5 s; `last7Days` 78.5 s; **Live floor 11.0 s**; Overview 66.7 s; chart `today` 69.6 s | 3,729 / 3,646 | 147 / 143 MB | 126.8 MB | 286 MB | 221 MB / 88 | none |
| (c′) | `last30Days` 173.5, 187.2 s; `last7Days` **503** at 2.5 s; Live floor 4.7 s; Overview **503** on its chart at 2.6 s; chart `today` 58.2 s | 3,648 / 3,646 | 134 / 138 MB | 129.2 MB | 300 MB | 209 MB / 67 | none |

**Second run:**

| Scenario | Durations (client) | Weight held at once, max: all / history | Heap after a full GC, max | Exits |
|---|---|---|---|---|
| (c) | `last30Days` 163.3, 174.3 s; `last7Days` **503** at 3.7 s; **Live floor 22.1 s**; Overview 66.4 s; chart `today` 65.9 s | 3,795 / 3,648 | 126.6 MB | none |
| (c′) | `last30Days` 203.6, 216.5 s; `last7Days` 83.4 s; **Live floor 18.9 s**; Overview 76.5 s; chart `today` 78.7 s | 3,778 / 3,619 | 131.2 MB | none |

The second run's (c′) published for 280 s, a median of 20 ms a second, and telemetry stored every one of the first
counter's 280 samples. The first run's (c′) failed before it recorded that.

- **The lane holds.** The Live floor never waited for weight. Its load started within about a second of its request,
  by its `oee.loaded` line, in every (c) and (c′) run, beside a history chunk of about 3,646.
  - First run, (c): its load (400 work centers, 72.1 work center-days) began at once and the request took 11.0 s.
  - First run, (c′): its passes were in flight from the plant card's current passes, so it computed none, in 4.7 s.
  - Second run: 22.1 s in (c) and 18.9 s in (c′). Its own load took 19.8 s and 16.1 s, because its production calls
    took up to 12.2 s while production (0.5 CPU) also served the history chunks' calls.
  - So the Live floor waited neither behind history nor behind the Overview. It missed spec section 8's 19,000 ms
    cold budget once, in the second (c), because the services it calls were busy.
  - The Overview's chart at `currentShift`, the second plant-wide current-shift load, did wait for room once: its load
    started about 10 s after its request, until the Live floor's load ended. That is the reserve filling as expected.
- **Totals.**
  - The loads open at once never weighed more than 3,795, within the bound.
  - History held at most 3,646 in the first run, within its 3,646.7.
  - In the second run's (c) it held 3,648. Its first chunk was cut while only the 400 work centers of the warm-up's
    Live floor had their shifts read (a reserve of 133.3), before the plant card read the other 60. This is the limit
    spec section 5 states.
- **No exits.** No container exited or was killed. Production held at most 88 calls at once.
- **Heap after a full GC** (the live heap, `--trace-gc`).
  - It peaked at 134.6 MB in (b), three `last30Days` at once: 50.2 % of Node's 268 MB, at the bound's 134 MB.
  - Everywhere else it stayed at 119.8 to 131.2 MB.
  - The `oee.loaded` readings, garbage included, peaked at 129 to 156 MB.
- **The Overview waits behind long loads.** Its plant card and its 8 rows read their previous shift's passes, which
  are history loads, so in (c) and (c′) they took 63 to 76 s.
  - Its urgency rows took 1.3 to 3.1 s.
  - Its chart at `currentShift` (a current-shift load) took 18.9 to 21.7 s.
  - The chart at `today`, a history load, took 58 to 79 s.
  - This is report only (Ruling 45).
- **Work-center's 2,400 ms deadline is crossed when (c)'s requests arrive together.**
  - In the first run's (c′) and the second run's (c), work-center's `shift-occurrences:batch` and `shifts:batch`
    timed out at 2.4 s. So `last7Days`, and once the Overview's chart at `currentShift`, answered 503
    `monitoring.section_unavailable`.
  - Work-center ran at its 0.5 CPU then, and no other session's containers were running.
  - The user names call also hit its 190 ms deadline once.
  - The work-center deadline was sized from requests sent one at a time (slowest 1,192 ms).
- **Viewers still take turns.** Three `last30Days` viewers took 232 to 268 s, and all three answered.
- **Telemetry's slowest call while ingesting** was 9,781 ms in the second run's (c′), under half of its 21,000 ms
  deadline, so that deadline stays. Production's slowest call was 19,510 ms, within its 31,000 ms.

### Before the lane, on battery

- **Code:** the process-wide load limit (9bcade6): the work center-days of every load holding contexts, summed, stay
  within the 3,800 of spec section 5, in arrival order.
- **Conditions:** the machine ran on battery throughout (charge 55 % to 35 %) and was about 2.2 times slower than in
  A2 to A4: one cold `last30Days` alone took 120.4 s here against 52.6 to 54.0 s there. Durations compare within this
  run, not with the tables above.
- **Scenarios:** as above, without the Overview's requests; telemetry stored every second of the first counter in
  (c′).

| Scenario | Durations | Load weight held at once, max | Performance heap at a load's start / end, max | Performance peak RSS | Production peak RSS / calls in flight | Exits |
|---|---|---|---|---|---|---|
| Reference: one `last30Days` | 120.4 s | 3,797 | 131 / 126 MB | 248 MB | 198 MB / 63 | none |
| (a) two `last30Days` | 235.5, 250.9 s | 3,798 | 135 / 130 MB | 263 MB | 200 MB / 56 | none |
| (b) three `last30Days` | 276.8, 317.9, 308.4 s | 3,798 | 146 / 143 MB | 287 MB | 198 MB / 59 | none |
| (c) two `last30Days`; `last7Days`; Live floor 400 | 233.5, 247.1 s; 84.9 s; **65.1 s** | 3,799 | 137 / 132 MB | 272 MB | 223 MB / 86 | none |
| (c′) (c) while telemetry takes in 500 messages a second | 132.0, 137.3 s; 46.8 s; **36.9 s** | 3,799 | 140 / 140 MB | 287 MB | 232 MB / 90 | none |

- **The limit holds the loads to one bound.** In every scenario the loads open at once never weighed more than 3,799
  work center-days. The `last30Days` loads ran chunk by chunk in turn (about 30 s a chunk on battery), and the small
  loads (the Live floor's, `last7Days`'s) ran beside a chunk when they fitted. No container exited or was killed, and
  production held at most 90 calls at once, against the 168 of the unchunked load that once killed it.
- **The heap readings pass 50 % of Node's 268 MB.** The bound assumes a load keeps the heap within 134 MB (57 MB at
  its start plus 0.0200 MB a work center-day). The readings on the `oee.loaded` line reached 135 MB in (a), 146 MB in
  (b) (54.5 %), 137 MB in (c) and 140 MB in (c′), against 131 MB for one load alone here and 140 to 143 MB in A1 to A4.
  They include garbage not yet collected; and while several loads run, each keeps its finished chunks' results until
  its last chunk ends, which the bound does not count. In (b) a chunk's starting heap rose from 129 to 146 MB as the
  three loads' results built up, and fell to 104 MB as they ended. The live heap is not measured here.
- **Each viewer waits for the others.** Loads take turns, so two `last30Days` viewers each wait about twice as long as
  one, and three about two and a half times. In (b) the second and third took 317.9 and 308.4 s by performance's log;
  the measuring client gave up on both at 300 s (Node's fetch waits at most 300 s for response headers), so the run
  records them as failed requests.
- **The Live floor waits behind long loads.** Cold at 400 tiles it took 10.9 s alone in this run, 65.1 s in (c) and
  36.9 s in (c′): it queues behind the chunks of the long loads that asked before it. Spec section 8's cold budget is
  19,000 ms.
- **Telemetry's slowest call while ingesting** was 5,062 ms in (c′) (at most 9,398 ms in the other scenarios), under
  half of its 21,000 ms deadline, so that deadline stays. Production's slowest call reached 18,592 ms in (c), within
  its 31,000 ms.
- **The longest event-loop hold** of a request was 4.9 s for one `last30Days` alone and 1.9 to 5.6 s with loads at
  once.

### One request at a time, with the limit

**With the lane, on mains power.** Run `final-fix3-remeasure-single`: the measure config's `monitoring/monitoring`
file, which set spec section 8's budgets, at code 821c42d.

| Request | First | Cold | Warm | A2 to A4 cold / warm | Budget cold / warm |
|---|---|---|---|---|---|
| Live floor, 10 tiles | 374 ms | 247 ms | 104 ms | 144 to 147 / 11 to 53 ms | 820 / 600 ms |
| Live floor, 50 tiles | 1,073 ms | 475 ms | 16 ms | 385 to 597 / 14 to 73 ms | 3,200 / 150 ms |
| Live floor, 400 tiles | 7,526 ms | 6,682 ms | 228 ms | 4,115 to 4,192 / 185 to 378 ms | 19,000 / 1,100 ms |
| Overview, 4 requests | 13.7 s | 17.4 s | 0.84 s | 11.0 to 11.5 / 0.45 to 0.52 s | none |
| `production` `last30Days` | 80.0 s | 78.6 s | 74.8 s (recomputed) | 52.6 to 54.0 s | none |
| GET /oee, past day, physical | 84 ms | | | 31 to 57 ms (first) | 600 ms |

- All of them are within spec section 8's budgets.
- The cold ones are slower than A2 to A4: about 1.6 times at 400 tiles, 1.5 times for `last30Days`. They stay within
  A1's 9.4 s and 90.0 s.
- The lane cannot add to a request that comes alone. Its loads are either current-shift loads, which never wait
  behind history, or history loads with nothing else held. As everywhere in these runs, the machine was slower than in
  A2 to A4.
- Spec section 8's budgets are unchanged.

**Before the lane, on battery:**

| Request | First | Cold | Warm |
|---|---|---|---|
| Live floor, 10 tiles | 551 ms | 179 ms | 127 ms |
| Live floor, 50 tiles | 1,650 ms | 955 ms | 77 ms |
| Live floor, 400 tiles | 11,987 ms | 10,910 ms | 555 ms |
| Overview, 4 requests | 19.5 s | 27.1 s | 1.7 s |

These ran on battery and are slower than A2 to A4, as everything in this run is, so they cannot show a difference by
themselves. The logs show that the limit had nothing to do here: the loads open at once in this pass weighed at most
310 work center-days, so no load waited, and a load that does not wait passes one addition and one comparison.

## A login burst at shift change

Measured in the same run. **Load model (Ruling 41):** no document gives a shift-change login rate, so the worst case
the plant size allows: the measured plant's 400 operators, one a physical work center, log in at once (400
`POST /api/v1/auth/login` sent together to user-service, each a cost-10 `bcrypt.compare` in bcryptjs). While they
ran, three probes went back to back: the operators' names call (`POST /internal/v1/users/names:batch` for the 400 ids,
as performance's `getUserNames` sends it, timed from the host), user-service's `/health/live`, and the Live floor's
operators section through performance, with performance's names cache dropped before each request.

| Measure | Result |
|---|---|
| The burst clears (the last operator logged in) | 54,980 ms after it started; logins took 2.3 to 54.9 s, median 30.5 s; all 400 answered 200 |
| Names call before the burst | median 9 ms, at most 58 ms |
| Names call during the burst: first / peak / last | 32,177 ms (sent with the burst) / 32,177 ms / 518 ms (sent at 54.5 s); the 31 between 576 to 834 ms |
| Names call after the burst | median 8 ms, at most 13 ms |
| `/health/live` during the burst | 471 ms, then one request sent at 0.5 s answered at 55.0 s (54,508 ms), as the burst cleared |
| The Live floor's operators section through performance | all 126 requests during the burst answered `operators` unavailable on all 400 rows (the user call ended at its 190 ms deadline); after the burst, available again from the second request on |

- **What holds user-service.** bcryptjs 3.0.3 computes a compare in chunks of up to 100 ms (`MAX_EXECUTION_TIME`,
  `bcryptjs/index.js:529`) and schedules the next chunk with `setImmediate` (`index.js:334`). Node runs every queued
  `setImmediate` callback in one pass of its event loop before it reads a socket again, so with hundreds of compares
  in flight one pass holds the loop for up to 100 ms a compare. The login's compare is
  `bcrypt.compare(data.password, user.password)` at `user/src/modules/user/user.service.ts:72`.
- **The user deadline is not resized here.** Twice the slowest names call would be 64.4 s, which would still stop a
  hung call before undici's 300 s. User-service did not answer the names call for its first 32 s, nor `/health/live`
  for 55 s, so no deadline makes the operators section available for that part of the burst. From 32 s to 55 s,
  though, the 32 names calls took 518 to 834 ms, so a deadline near 2 s would have answered the operators section for
  the burst's last 23 s or so; the 190 ms one did not. The 190 ms deadline stays for now, and the operators section
  answers `monitoring.section_unavailable` until the logins have cleared. The owner moved password checks off
  user-service's event loop to a session of its own (N2); the user deadline is resized after that fix, in that
  session. That fix and its measurement: [login-burst.md](login-burst.md).

## The call deadlines with the screens open together

Measured on 30 November 2026, on mains power, with `pnpm --filter e2e-tests test:concurrent` (plant of 460, 30 days,
compose limits).
- The services performance calls (production, telemetry, work-center, user) log every request they answer, so each
  call's time inside the callee is recorded beside the time performance saw.
- **Why:** the re-measure with the current shift's lane crossed two deadlines when (c)'s requests came together.
  Work-center's 2,400 ms cut `last7Days` and once the Overview's chart at `currentShift`. User's 190 ms cut the
  operators' names once, with no login burst.
- **The main cause is performance's own event loop.** It held for up to 5,214 ms in these runs, and a call in flight
  during a hold is seen as at least the hold, whatever the callee does.
- **Rule (owner, 2026-11-30: "Eşzamanlı ölçümle boyutla"; Rulings 52 and 53):** each deadline is twice the largest of
  three figures, rounded up to two figures, and never lowered:
  - (a) the slowest uncut call performance saw, in these runs and in the earlier re-measure on mains power;
  - (b) the calls cut in the earlier concurrent runs, as lower bounds;
  - (c) performance's longest event-loop hold on mains power.

**Runs** (`.superpowers/.../runs/final-fix5-*`):
- `red-c`: (c) and (c′) at the old deadlines. It passed the harness's new check: no section failed inside the
  scenarios. But a user names call was cut at 190 ms in the warm-up before them.
- `measure-all`: reference, (a), (b), (c) and (c′), with every deadline lifted to 290,000 ms in the copied checkout
  only.
- `measure-c2` and `measure-c3`: (c) and (c′) twice more, lifted.
- `prove-1` and `prove-2`: (c) and (c′) at the values the lifted runs gave (production 34,000, telemetry 21,000,
  work-center 9,900, user 9,900 ms).
  - In both, no call was cut, no section failed, no service answered a 5xx, and no container exited or restarted.
  - `prove-2` then showed a slower call and a longer hold than the lifted runs, which raised every value by the rule.
  - No call in either run came near the value it ran at, so the deadline timers never fired. The higher values
    change nothing in what these runs measured.
- No call was cut and no section failed in the lifted runs. The login burst is left out: it is N2's load.

| Service | Old deadline | Slowest call performance saw (a) | Cut earlier (b) | Slowest inside the callee, performance's calls | New deadline, and what set it |
|---|---|---|---|---|---|
| production | 31,000 ms | 19,510 ms (the production chart's `last30Days`, the earlier re-measure); 17,161 ms in these runs | none | 10,507 ms (`job-order-records:batch`) | **40,000 ms**, (a) |
| telemetry | 21,000 ms | 11,884 ms (the production chart's `last7Days`, (c′), `prove-2`) | none | 11,509 ms (`historian/summaries:batch`, the same (c′)) | **24,000 ms**, (a) |
| work-center | 2,400 ms | 1,912 ms (`last7Days`, (c′), `measure-c2`) | 2,604 ms (`last7Days`, concurrent re-measure (c)) | 673 ms (`operators/active:batch`) | **11,000 ms**, (c) |
| user | 190 ms | 888 ms (the operators' names, a warm-up, `measure-c2`) | 378 ms (the operators' names, concurrent re-measure (c′)) | 7 ms (`users/names:batch`) | **11,000 ms**, (c) |

- **Performance's longest event-loop hold:**
  - 5,214 ms in `prove-2`'s (c′), the production chart's `last7Days`, which is (c). It is the request in which
    performance saw production's 17,161 ms and telemetry's 11,884 ms.
  - 3,735 ms in `red-c`, 3,563 / 3,118 / 2,054 ms in the lifted runs, 2,116 ms in `prove-1`.
  - 4,924 ms in the earlier mains re-measure.
- **Production's (a) comes from the earlier re-measure (Ruling 53).**
  - Its slowest call there was 19,510 ms: the 30-day chart at 12:53:40 UTC in the second run, uncut, with no other
    session's containers running.
  - 2 × 19,510 = 39,020, so 40,000 ms. In these runs production's slowest call was 17,161 ms.
- **Inside the callees, work-center and user stay fast.**
  - Work-center answered performance's calls in at most 673 ms, and user's names call in at most 7 ms.
  - Performance saw them at up to 1,912 and 888 ms. The difference is time spent waiting on its own event loop.
  - Telemetry itself took up to 11,509 ms, in (c′) while ingesting.
- **The Live floor at 400, cold, beside the long loads**, against spec section 8's 19,000 ms:

| Run | (c) | (c′) |
|---|---|---|
| `red-c`, old deadlines | 11,703 ms | 18,572 ms |
| `measure-all`, lifted | 14,119 ms | 19,004 ms, 4 ms over the budget |
| `measure-c2`, lifted | 11,508 ms | 18,310 ms |
| `measure-c3`, lifted | 11,375 ms | 15,335 ms |
| `prove-1` | 9,160 ms | 12,727 ms |
| `prove-2` | 11,708 ms | 12,988 ms |

- **What is still open:** the user value gets the load of operators logging in at once added in user-service's own
  session, after its fix.

## What held the event loop, and slices

Measured on 1 December 2026 with `pnpm --filter e2e-tests test:concurrent` (plant of 460, 30 days, compose limits). Every
scenario ran on mains power; sliced-1's seeding and single-request pass partly ran on battery (mains from 14:35 UTC).

**What held it.** A CPU profile of performance's container, sampled every 10 ms and written in 2-minute segments, during
a `last30Days` alone and (c). Time in holds of 300 ms or more:
- a chunk's compute loop (`computeChunk` over `computePass`, one turn for the whole chunk): about 55 s, of which
  `productionOf` 15 s, `splitAtBoundaries` 7.8 s and the plant time zone's offsets (`range.ts`) 13.5 s;
- `loadContexts`' loops over the requests (facts, telemetry windows, call bodies): about 34 s, single stretches up to
  0.8 s;
- garbage collection: 69 s, single pauses up to 0.3 to 0.9 s (mark-compact) and 0.1 to 0.3 s (scavenge), which no
  slicing shortens;
- serialising cache parts (up to 0.6 s at a time) and parsing large answers (up to 0.3 s).

**Slices** (`performance/src/lib/slices.ts`, ulasdnz/edmes#17): those loops yield with `setImmediate` once they have run
10 ms. Worker threads were measured and not chosen: handing one chunk of 122 passes (3,627 work center-days, 32 MB)
to a worker costs 1,235 ms to serialise and 1,471 ms to deserialise on the main thread, against 1,592 ms to compute it.

| Run (code) | Scenario | Longest hold | `last30Days` ×2 | Live floor 400 | `last7Days` | Overview |
|---|---|---|---|---|---|---|
| base-1 (`de35dce`, before #17) | reference | 2,389 ms | 74.4 s (alone) | | | |
| | (c) | 4,404 ms | 174 / 185 s | 21.9 s | 64 s | 58 s |
| | (c′) | 4,509 ms | 241 / 259 s | 21.2 s | 114 s | 104 s |
| sliced-1 (`ff7c4c4`) | reference | 717 ms | 77.7 s (alone) | | | |
| | (a) / (b) | 704 / 1,116 ms | 127 / 139 s; three 188 to 220 s | | | |
| | (c) | 1,498 ms | 259 / 282 s | 32.3 s | 123 s | 120 s |
| | (c′) | 1,153 ms | 229 / 245 s | 28.3 s | 87 s | 74 s |
| sliced-2 (`ff7c4c4`) | (c) | 705 ms | 155 / 164 s | 13.2 s | 67 s | 59 s |
| | (c′) | 1,178 ms | 158 / 172 s | 19.7 s | 72 s | 64 s |

- Since #15, (c) also sends GET /oee over the current shift and from the previous shift to now, so it is heavier than
  in the sections above; compare within this table.
- The loop monitor counted dozens of 1 to 4.5 s holds in base-1's scenarios and one of 1.2 s in sliced-2's.
- Sliced-1's (c) was the slow outlier. Its production calls in flight (70) matched base-1's (64), and sliced-2 repeated
  (c) faster than base-1.
- Heap after a full GC stayed at 122.7 to 140.8 MB in every run.
- Both base and sliced runs show one hold of 9 to 17 s about 45 s after the seed's start, outside every scenario. It
  predates the slices and is a follow-up.

**The call deadlines after the slices** (owner, 2026-12-01: sized from the runs after the slices, and they may go down
when the code that holds the event loop changes). Twice the larger of the slowest call performance saw in sliced-1 and
sliced-2 and their longest hold (1,498 ms), rounded up to two figures:

| Service | Old | Slowest call after the slices | New |
|---|---|---|---|
| production | 40,000 ms | 22,692 ms (sliced-1's (c); 18,758 ms inside production) | **46,000 ms** |
| telemetry | 24,000 ms | 11,799 ms (sliced-1's (c)) | **24,000 ms** |
| work-center | 11,000 ms | 3,418 ms (sliced-1's (c′)) | **6,900 ms** |
| user | 11,000 ms | the hold, 1,498 ms; names call 98 ms; argon2 login burst's names-call peak 1,318 ms | **3,000 ms** |

- Production's rise comes from production itself: at 0.5 CPU it serves the history chunks' calls, and base-1 saw a
  27,705 ms call too. Measure production and the client timeouts again once the store of closed-period figures lands.
- The current-shift client timeout follows to 65,000 ms ("The web client's timeouts", below), so it stays above
  production's deadline.

## The web client's timeouts

`packages/api-client/src/timeouts.ts`. Every other request of the web app and the operator panel ends after 15 s. A
client timeout ends only the screen's wait: performance goes on computing the abandoned request. So the app does not
retry a monitoring read that timed out (it still retries one whose connection failed), and the screen shows the
timeout.

Each monitoring value is twice the slowest answer measured with the current shift's lane, on mains power, under the
compose limits (plant of 460, 400 work centers), rounded up to two figures. That is the rule of the call deadlines,
applied to the client. The figures are from "With the current shift's lane, on mains power" above; the call-deadline runs
after it are not slower.

| Reads | Slowest measured | Timeout |
|---|---|---|
| `monitoring/work-centers` without `oeePrevious`; `monitoring/production?range=currentShift` | 32,347 ms, the Live floor at 400 beside long loads (sliced-1's (c), "What held the event loop, and slices"); before, 22,061 ms | 65,000 ms (was 45,000) |
| `monitoring/plant`; `monitoring/work-centers` with `oeePrevious`; the chart's `today` and `last7Days` | 83,426 ms, `last7Days` beside long loads (second run, (c′)); the chart's `today` 79 s; the Overview 63 to 76 s | 170,000 ms |
| The chart's `last30Days` | 267,930 ms, three `last30Days` at once (first run, (b)); one alone 105.4 s | 540,000 ms |

- Spec section 8's 19,000 ms for the Live floor is not the source: the request took 22,061 ms in one run, and twice
  the budget would be less than the 46,000 ms performance waits for production, after which it still answers, with
  that section's error.
- `GET /oee` and `/oee/series` keep 15 s, not derived yet. Since the lane follows the pass (spec section 5), those for
  the current shift load in the lane. Beside the long loads, `GET /oee` for the current shift answered in 2.2 and
  13.6 s, under those 15 s, and one from the previous shift's start to now in 44.6 and 43.9 s, over them ("With the
  lane following the pass" above). By the rule, the current shift's would join the current-shift reads' 65,000 ms (it
  waits behind production's 46,000 ms deadline), and the others the history reads' 170,000 ms.
- Viewers of a long chart take turns, so more than three of `last30Days` at once wait longer than any value measured
  here.

**When to derive them again:** when the store of closed periods lands, and when the load bound, the lane or a call
deadline changes. Run `test:concurrent` and the one-at-a-time measure again on mains power and apply the rule to the
new slowest answers; the values go down as well as up. A value for reads of the current shift stays above the call
deadlines it waits behind (production's 46,000 ms). A class whose value is no longer above that one's joins it.

## Closed periods kept

Measured on 2026-12-01 with `e2e/src/monitoring/closed-periods.measure.test.ts` under the compose limits, plant 460 over 30 days, the same file run once on `main` at bfabd11 (before) and once on this branch at eec42c5 (after), on mains power (battery status 2, charge 89 to 100 %). Every step starts after a refresh dropped every Redis pass, as a minute later does; durations from each request's `monitoring.read` line, one run each.

| Step | Before | After |
|---|---|---|
| `last30Days`, store empty (filling it) | 69.2 s, held 606 ms | 71.5 s, held 893 ms |
| `last30Days`, a refresh | 62.2 s, 460 passes | 7.5 s, 460 passes (today's) |
| `last7Days`, store empty | 18.9 s | 19.9 s, held 1,113 ms |
| `last7Days`, a refresh | 17.8 s | 4.2 s |
| The Overview alone, a refresh | 17.5 s | 10.5 s |
| Screens together (both long charts, `today`, the Live floor at 400, the Overview), a refresh: Overview / Live floor | 35.1 s / 13.4 s | 14.4 s / 14.3 s |
| The same at a shift change (previous shift not kept yet) | 45.3 s / 16.4 s | 16.7 s / 15.1 s |
| The same with the store empty | 45.3 s / 8.0 s | 35.3 s / 10.3 s |
| Longest event-loop hold, screens together: refresh / store empty | 601 / 710 ms | 903 / 1,346 ms |
| Heap after a full GC (`--trace-gc`), max | 128.8 MB | 157.4 MB |

- The Live floor stays within spec 2026-11-25 section 8's 19,000 ms cold budget in every step, before and after.
- **Cost in that first measurement:** a fill held the heap and the event loop longer: one request held 13,340 kept day pieces' results where it held 460 passes, and the peak was 157.4 MB, 59 % of Node's 268 MB heap. The fill is bounded since; see below.
- **The store at plant 460** after both long charts and the Overview: 23,000 kept passes (13,340 days, 9,200 shift pieces, 460 previous shifts), 26.0 MB of data (1.1 KB a pass), 2.7 MB on disk compressed, 2.7 MB of indexes.

**The fill bounded, and compared with `main`.** The table above is the first measurement (eec42c5), where a fill held every piece's result. Since then:

- a chart asks for its passes in batches no heavier than the load bound and adds each into its sums before the next (`passBatches`);
- a kept piece weighs its period plus 0.3 work center-days (`passLoadWeights`), from the 0.0056 MB a piece measured while 3,666 pieces were held;
- the kept passes and the ones computed are read side by side, sharing one outage state: after an outage in either, the other sends no load and the chart answers within the failed call's deadline.

Scenario (c) of the concurrent harness (two `last30Days`, a `last7Days`, the Live floor at 400, the Overview, `today` and two `GET /oee`), store empty, on 2026-12-01, mains power, two runs each back to back on `main` at 202898c and on this branch at 3d2b8d4:

| (c), store empty | `main` 1 | `main` 2 | Branch 1 | Branch 2 |
|---|---|---|---|---|
| Heap after a full GC, max | 129.5 MB | 133.2 MB | 132.6 MB | 137.9 MB |
| `last30Days` | 163.5 / 172.9 s | 175.9 / 183.5 s | 108.0 / 104.0 s | 104.4 / 100.4 s |
| `last7Days` | 79.8 s | 82.2 s | 71.5 s | 54.0 s |
| Live floor at 400 | 21.2 s | 22.4 s | 13.0 s | 7.0 s |
| The Overview | 62.8 s | 58.8 s | 37.5 s | 47.7 s |
| Chart `today` | 64.7 s | 59.6 s | 39.1 s | 33.2 s |
| Exits, failed sections | none | none | none | none |

- **(c) runs at the bound on `main` too:** 129.5 and 133.2 MB against the bound's 134 MB. The branch is 3 to 5 MB above it, within the spread between two runs of one build (the same branch code gave 140.0, 143.4 and 151.1 MB in three earlier runs), and one branch run is over 134 MB.
- Two and three `last30Days` at once, store empty (488cf72): 130.6 and 128.6 MB, fills in 84 to 89 s.
- **A refresh on the branch** (3d2b8d4, the closed-periods measurement, one run): `last30Days` 2.5 s, `last7Days` 3.7 s, the Overview 10.5 s; the screens together: Live floor 9.5 s, Overview 10.9 s, `last30Days` 5.5 s, `last7Days` 9.7 s. Filling the store: `last30Days` 70.5 s, `last7Days` 15.3 s.
- **Where the heap goes at the peak of (c)** (sampling heap profile after the major GC that left the highest heap, `e2e/src/support/heap-hook.cjs`): 26.9 MB is the data loaded from the other services, which the bound counts; no other site holds 8 MB, and about 55 MB is spread over sites under 2 MB each.
- **Follow-up:** the weight counts loaded days and kept pieces, not the working memory each request in flight needs. With many requests at once, as in (c), that part decides whether the heap ends just under or just over the bound, on `main` as on the branch.
