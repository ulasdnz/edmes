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

| Measure | Before | After Task 3 |
|---|---|---|
| Queued messages after the outage | 903,804 (908,500 published) | 902,886 (906,500 published) |
| Broker store | 135,570,928 B | 136,999,976 B (150.0 B per queued message) |
| Persistence save | 2.22 s, 256,560,650 B | 0.84 s, 259,263,434 B |
| Telemetry stored the backlog within | 685 s, 1,338 samples/s | 519 s, 1,710 samples/s |
| Telemetry caught up from the reconnect | 1,078 s | 745 s |
| Telemetry peak memory (RSS) while it caught up | 93 MB docker stats (143 MiB) | 94 MB docker stats (148 MiB) |
| Telemetry peak CPU while it caught up | 0.61 cores | 0.65 cores |
| Performance peak memory / CPU | 68 MB / 0.31 cores | 69 MB / 0.33 cores |
| Performance peak lag behind `events.telemetry` | 2,963 entries | 4,324 entries |
| Counter samples lost | 0 of 1,322,100 | 0 of 1,170,450 |
| Run-mode transitions lost | 0 of 212 | 0 of 194 |
| Dropped-message counter, session-lost logs | 0, 0 | 0, 0 |
| Error lines in any service | 0 | 0 |

The run was not repeated for a spread, so the differences between the two columns are one run each.

## After

Filled in when the monitoring read API is accepted.
