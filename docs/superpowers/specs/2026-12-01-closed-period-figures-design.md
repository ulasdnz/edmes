# Closed-Period Figures — Design

**Date:** 2026-12-01.
**Status:** Accepted 2026-12-01 (the owner, through the session answering for them: "finish it, no waiting on approvals"); implemented in the same branch.
**Related:** `2026-11-25-monitoring-read-api-design.md` (the monitoring read API, merged as ulasdnz/edmes#10; its section 5 holds the pass cache, the chunks, the bound and the current shift's lane), `docs/performance/monitoring-baseline.md` (every "before" figure below).
**Decided by:** the owner on 2026-11-29 ("Önce böl, sonra sakla": chunk long ranges first, keep closed periods in a plan of their own after the merge). On 2026-12-01 the owner asked the session that built the read API to answer this design's questions in their place, by one criterion: which option gives the customer the data that really serves them, in the most performant reasonable way. Those answers are marked "(answered for the owner, 2026-12-01)". Choices marked "(my call)" are technical and were settled by measurement; the owner can overturn any of them.

## 1. Problem

What happens today, measured at a plant of 460 work centers over 30 days of history under the compose limits (`monitoring-baseline.md`, "After, under compose limits" and "Requests at once"):

| Fact | Source |
|---|---|
| One cold `last30Days` chart takes 52.6 to 105.4 s; one cold `last7Days` 12.7 to 21.4 s. | baseline, "Durations" and "With the current shift's lane" |
| The 30-day chart is computed again at every refresh. Its pass key holds `to`, which is now rounded down to 30 s, so each 30 s window is a new key, and the screen refreshes every 60 s. The 29 closed days are thrown away and computed again each time. | `pass.cache.ts:42`, `range.ts:46-51`, spec section 6 |
| A pass over a closed period (the previous shift, yesterday) lives 60 s. The Overview's plant card and rows compute the previous shift of every work center again about once a minute. | `pass.cache.ts:30`, spec section 5 |
| With the screens open together, the Overview's plant card and its 8 rows took 63 to 76 s: their previous-shift passes are history loads and wait behind the long charts' chunks. | baseline, "With the current shift's lane, on mains power" |
| Performance's event loop held for up to 5,214 ms during a `last7Days` load; the work-center and user call deadlines are sized around that hold (11,000 ms each). | baseline, "The call deadlines with the screens open together"; `deadlines.ts` |

The cause is one: no figure of a closed period outlives 60 seconds.

## 2. Goals, non-goals, anti-goals

Goals:

- A closed period's figures are computed once, and again only after something that changes them is written, or after the announcement of such a write may have been lost.
- A 7- or 30-day chart costs the read of what is kept plus the period still running.
- The Overview's plant card and rows do not wait behind long charts.
- History follows today's rules: a correction (a standard, a scrap entry, an adjustment, a stop, a late sample), a reason's OEE flag or a policy changed afterwards shows in every figure it touches within 60 s, as now (answered for the owner, 2026-12-01: "Recalculate the closed periods the change affects, within the same 60 s visibility the owner already accepted").
- What is kept is bounded by what a screen can still ask for; no retention number is invented.

Non-goals:

- Computing on a timer. Figures are still computed when a screen asks (spec 2026-11-25, section 5: an idle floor costs nothing); keeping them only spares the computing again.
- Keeping the current shift's OEE in pieces. OEE ratios are not sums, so the current-shift pass the Live floor and the plant card read stays one pass, every 30 s, in its lane.
- Reports over arbitrary past periods. `GET /oee` with a past `from`/`to` keeps its 60 s lifetime.
- An outbox in the publishing services (section 6.6).

Anti-goals: a kept figure that stays wrong without anyone knowing; Redis filled to its `noeviction` limit, which would stop every service's events; a retention or lifetime number nobody can justify.

## 3. What is kept

A **kept pass** is a pass (spec 2026-11-25, section 4.3) over a closed period that screens ask for again and again: one work center, a period whose `to` equals its `end` and lies in the past, and its four parts. It keeps the pass key it has today, so every reader that builds the same request finds it. Only its lifetime changes: instead of 60 s, it is kept until no screen can ask for it any more, or until a change drops it (section 6).

| Kept pass | Variant, step | Read by | Kept until |
|---|---|---|---|
| A plant day of a work center | `production`, `day` | `last30Days` | the plant midnight 30 days after the day starts, when it leaves the range |
| A shift occurrence of a work center, or the time between two occurrences, cut at the 7-day range's start | `production`, `shift` | `last7Days` | the moment it leaves the 7-day range: the plant midnight seven days after the day its end falls in; a piece cut at the range's start, the next plant midnight |
| The previous shift of a work center that has a shift now | `full`, none | the plant card, the rows' `oeePrevious`, `GET /oee?range=previousShift` | the end of the work center's current shift, when it stops being the previous one |
| Yesterday of a work center | `full`, `hour` | `GET /oee?range=yesterday`, `GET /oee/series?range=yesterday` | the next plant midnight |

- Every lifetime comes from the range that reads the pass: nothing is kept past the moment its range moves on, and no number is invented.
- A closed pass no row of the table names (`GET /oee` over a past `from`/`to`, the previous shift when no shift runs now) keeps its 60 s.
- Production passes read no reason and no policy (6.1), so a reason or a policy changed afterwards never drops them.

## 4. How a read uses it

- **`last30Days`.** Each work center's 29 closed plant days are kept passes. The day still running is today's pass, the key the `today` chart already uses, of which the chart reads `summary`. Buckets and totals are the sums they are today, because production figures add up across periods: the pass's own buckets already add up to its total (`oee.compute.ts:900-902`).
- **`last7Days`.** Each work center's 7 days are cut into its shift occurrences and the time between them. Every piece that has ended is a kept pass, and only the piece holding now is computed. The occurrences are the buckets as today; the totals add every piece, so production outside shifts still counts (spec 2026-11-25, 3.2).
- **An adjustment on a boundary.** A pass counts an adjustment at its `to` only when that `to` is the end of the whole read (`oee.compute.ts:813`). Kept passes are read inside longer ranges, so a kept production pass counts an adjustment at its `from` and never at its `to`. The same adjustment would otherwise count in two adjacent days.
- **The Overview.** The plant card's `oee.previous` and the rows' `oeePrevious` read the kept previous shift. It is computed once, by the first read after the shift change, and read from then on until the next change.
- **What is missing is computed as today:** in chunks, within the bound, in the history lane, with the in-flight sharing of `getPasses`. Only the lifetime written differs.
- **A chart reads in batches.** A chart asks `getPasses` for its passes a batch at a time, each no heavier than the bound, and adds each batch into its sums before it asks for the next (`passBatches`). A fill of the 30-day chart then holds one batch's results, not 13,340 pieces'. The passes not kept come first, so a refresh computes today's passes in one load.

## 5. Where it is kept

Kept passes live in a MongoDB collection of the performance service, `kept_passes` (my call, measured in section 7). Live passes and the other closed ones stay in Redis for 30 and 60 s, as now.

| Field | Meaning |
|---|---|
| `key` | The pass key of spec 2026-11-25, section 5, unique |
| `workCenterId`, `variant`, `from`, `to` | What a drop selects on |
| `parts` | The four parts, as the JSON string Redis holds today; a read parses only the parts it asked for |
| `tagIds` | The counter or speed tag the pass read, for late samples (6.4) and `tag.updated` |
| `expiresAt` | The end of its lifetime (section 3). The service's clock decides, as it decides every period: a read skips a pass past it, and every write deletes those (my call: a TTL index would decide on the server's clock, and the store grows only with writes, so it stays bounded) |

- Indexes: `{ key: 1 }` unique for reads, `{ workCenterId: 1, to: 1 }` for drops, `{ expiresAt: 1 }` for the expiry.
- `getPasses` reads kept keys with `find({ key: { $in } })`, 5,000 keys a query so that no query nears MongoDB's 16 MB command limit (one query would at about 5,000 work centers), and the others with one `MGET`, both before it computes anything. It writes each chunk's kept passes with one `bulkWrite` of upserts and the others with one Redis pipeline, as now.
- The collection holds a cache, not records anyone changed: it has no audit log, `timestamps: true` like every model, and is written with `bulkWrite` and `deleteMany`.

Why not Redis, where the other passes are:
- Redis runs with `--maxmemory 1gb --maxmemory-policy noeviction` and holds every service's event streams. A kept store that grew past its measured size would make Redis refuse writes, and every service would stop publishing. In MongoDB the same mistake costs disk on a 512 GB to 1 TB SSD.
- A drop is a time-overlap query: `deleteMany({ workCenterId, from: { $lt: to }, to: { $gt: from } })` on an index. In Redis it needs an index of its own per work center, kept in step with the keys and their expiry.
- Dropping everything (6.6) is one `deleteMany({})`, not a scan of every key.
- Reading is not slower where it matters: section 7.

## 6. How a change reaches what is kept

### 6.1 Dropping

- A change drops the kept items it can alter: it deletes them, and the next read that needs one computes it again. Nothing is computed when the change arrives, so a burst of changes, or every publisher's gap after a Redis outage (6.6), never starts a load by itself (answered for the owner, 2026-12-01: "drop lazily").
- A drop names a work center (or every work center), what it reaches (production figures, OEE passes or both) and a time span. It deletes that work center's kept items whose period overlaps the span. An open span ends at the moment of the write: a record that was open before the write already covered every kept period after its start.
- Production figures read job windows, standards, planned stops, scrap entries, adjustments, the counter or speed samples and the product's unit. They read no unplanned stop, no reason and no policy: the plan subtracts every planned stop whatever its reason (`interval-normalizer.ts:103-109`, `oee.compute.ts:911`), and the `production` variant loads no unplanned stop (`oee.load.ts:183`). OEE passes read all of it.

### 6.2 What each change drops

| Change | Written by | Announced today | Reaches | Drops |
|---|---|---|---|---|
| A job order started, its `startTime` possibly in the past | production, `startJobOrder` (`job-order.service.ts:222-267`) | `job_order.started { jobOrderId, workCenterId }` | both | `[startTime, now)` |
| A job order ended, its `endTime` possibly in the past | production, `endJobOrder` (`:284-307`) | `job_order.ended { jobOrderId, workCenterId }` | both | `[endTime, now)` |
| A started job order patched | production (`:131-144` refuses the product, the work center, the plan, the quantity and the planned start once started; times are never patched) | `job_order.updated` | none: what is left (due date, description, props) changes no closed figure | nothing |
| A scrap entry created, edited (amount, times, reason) or deleted | production, scrap-entry service | `scrap_entry.* { scrapEntryId, jobOrderId, workCenterId }` | both: production counts all scrap, OEE quality reads its reason | its span before and after the write |
| An adjustment created, edited (amount, time) or deleted | production, quantity-adjustment service | `quantity_adjustment.* { adjustmentId, jobOrderId, workCenterId }` | both | its time before and after the write |
| A product standard created (its `validFrom` may lie in the past, with a `backdateReason`), its rates edited, or deleted | production, product-standard service | `product_standard.* { standardId }`: no work center, no validity, and a deleted standard can no longer be looked up | both | its validity, `[validFrom, the next standard's validFrom)` or open |
| A product's unit changed | production, product service | `product.updated { productId }` | production figures: the series are grouped by unit | every work center, all time |
| A unit's symbol changed | production, uom service | `uom.updated { uomId }` | production figures | every work center, all time |
| A planned stop created (possibly in the past), edited, started, closed, cancelled or deleted | performance | `planned_stop.* { plannedStopId, workCenterId }` | both: the plan subtracts planned stops | its interval before and after the write |
| An unplanned stop opened, closed, given a reason or converted | performance (run mode and the stop routes) | `unplanned_stop.* { unplannedStopId, workCenterId }` | OEE passes | its interval before and after the write |
| A reason created, edited (`affectsOee`, usages) or deleted | performance | `reason.* { reasonId }` | OEE passes | every work center, all time |
| A policy edited | performance | `policy.updated { workCenterId }`, `null` for the plant default | OEE passes | its work center, all time; the plant default: every work center |
| A work center edited (type, tag bindings, productivity mode) | work-center | `work_center.updated { workCenterId }` | both | that work center, all time |
| A tag's behavior changed | telemetry | `tag.updated { tagId }` | both | the work centers bound to it, all time. Digits, tolerance and limits act at ingestion and change no stored sample |
| A sample stored late (a device's buffer, the broker's backlog after an outage) | telemetry ingestion | `tag.value.recorded { tagId, occurredAt, ... }` for every stored sample | both | the bound work center from `occurredAt` on, only when something kept ends after it (6.4) |
| A shift definition or a calendar changed | work-center | `work_center.schedule.changed`, `work_center.shift.*` | none | nothing: kept items are keyed by their exact boundaries, so a changed occurrence is a new key |

### 6.3 What the announcements gain

- Every production event in the table above gains the time span it touched (answered for the owner, 2026-12-01: "Scrap, adjustments, job-order start and end, and standards should carry workCenterId and the time span touched, before and after"). It is `CLAUDE.md`'s routing-key rule, which already makes `job_order.updated` carry `previousWorkCenterId`: the service that writes knows the old and the new values at write time, and a consumer must not fetch the previous state.
  - The field is `affected: { from, to }`, ISO instants with `Z`, the union of the span before and after the write; `to` is `null` when the span is still open.
  - `product_standard.*` also gains `workCenterId` and `productId`. A deleted standard's event carries what it covered at delete time.
- Performance's own stop events (`planned_stop.*`, `unplanned_stop.*`) gain the same field. Performance reads its own stream, `events.performance`, like the others, so every drop takes one path and gap detection covers all of them (my call; dropping in process at about 25 write sites would be a second path with its own failure modes).
- An event that reaches kept passes but carries no `affected` (one published before this change) drops its work center's kept passes for all time.

### 6.4 Late samples

- Performance already reads every entry of `events.telemetry`: a consumer group gets the whole stream, and its handler skips the samples of tags that decide no run mode (`subscribers.ts:69-99`). Every stored sample is an entry.
- Each kept pass records the counter or speed tag it read. Performance keeps, in memory, the work center of each such tag and the latest `to` it has kept for that work center. It knows them all, because it drops everything kept when it starts (6.6).
- A sample whose `occurredAt` is before that `to` drops the work center's kept passes from `occurredAt` on. Samples of a tag are stored in time order (`ingestion.pipeline.ts:232-236` refuses older ones), so a later sample can change nothing before an earlier one; for a speed tag every period after the sample changes, because the area extrapolates the last sample's value.
- Ordinary samples arrive within seconds of `occurredAt`, after the last kept `to`, and cost a map lookup and a comparison (measured in section 7).
- Not chosen (my call):
  - **A watermark in telemetry**, "everything up to T is stored", with a pass kept only once T has passed its end. Telemetry stores a sample only when its value changes (`ingestion.pipeline.ts:247-253`): a stopped machine stores nothing, its watermark never moves, and its periods would never be kept. A watermark of received messages instead would rest on every edge device publishing unchanged values, which nothing guarantees.
  - **A "late sample" signal from telemetry**, aggregated per tag and period. It needs the same watermark to know what is late.

### 6.5 A change that lands while an item is being computed

- A load that started before a correction reached the database can finish after the drop and write the old figure back. To prevent it, performance numbers every drop. A load records the last drop number when it starts, and before writing each item it checks the drops made since: an item one of them overlaps is answered but not kept.
- The drops are kept in memory only as long as a load older than them is still running.
- The other order is safe by construction: a load that starts after the correction reached the database reads it, and a drop that arrives after the item was written deletes it.

### 6.6 A lost announcement

Every service publishes fire and forget: when XADD fails, the event is logged as `events.publish.failed` and dropped. Consumers also lose entries when a stream is trimmed (`MAXLEN ~ 10000`, about 7 s of telemetry at the capacity suite's rate) before they read them. Gap detection catches both (answered for the owner, 2026-12-01: "B, gap detection with a publisher restart counted as a gap"):

- **In `@mes/events`**, so every publisher and consumer gets it once.
  - `publishEvent` adds two stream fields to every entry: `publisher` (a random id drawn when the process starts) and `seq` (a counter per stream in that process, increased before XADD, so a failed XADD leaves a hole). Entries from one process go through one connection, so they reach the stream in `seq` order.
  - `createStreamConsumer` takes an `onGap(gap)` callback. It keeps the last `seq` of each publisher, noted when an entry is delivered and before its handler runs, and calls it when an entry's `seq` skips (`missed`), when a publisher it has not seen appears on a stream where it already saw another (`publisher_restarted`), or when it dead-letters an entry (`dead_lettered`). An entry whose `seq` is not above the last one is a redelivery, not a gap.
  - It assumes one consumer per group, as every service runs today: two consumers of one group would each see part of a publisher's sequence and report gaps that are not there.
- **In performance**, a gap on `events.production`, `events.telemetry`, `events.work_center` or `events.performance` drops every kept pass, since any of their events could have reached any of them. A gap on `events.user` drops nothing.
- **An entry dead-lettered** after its handler failed five times is lost to the consumer as surely as a trimmed one: the consumer reports it as a gap too.
- **When performance starts**, it cannot know what it missed while it was down, so it drops every kept item, and its consumer takes the first entry of each publisher as the start of its sequence.
- **When a drop fails** (the store cannot be reached), the item would stay wrong. Performance then reads nothing from the store and keeps nothing until a drop of everything has succeeded.
- **Not chosen:** recomputing everything every N hours (A) gives up to N hours of wrong figures and an N nobody can justify; an outbox (C) needs transactions, and the compose MongoDB is standalone (answered for the owner, 2026-12-01).

## 7. Measured

**What a read loads**, counted by the tests on the stub floor (`production.service.test.ts`, "closed periods kept"), with Redis emptied so that only the store can answer:

| Read | Before | After |
|---|---|---|
| `last30Days` at 10:42 | every work center's 29 days and 10 h 42 min, about 29.45 work center-days each, at every refresh | today's 10 h 42 min only: 0.446 work center-days each |
| `last7Days` at 10:42 | every work center's 6 days and 10 h 42 min | the piece holding now, 06:00 to 10:42: 0.196 work center-days each |
| The Overview's previous shift | the whole previous shift of every work center, about once a minute (60 s lifetime) | once per shift change |

The charts built from pieces equal the charts computed whole, bucket by bucket and in their totals, to 1e-9, with adjustments on the plant midnight and on shift boundaries, scrap across midnight, a job running across midnight and production outside every shift.

**Corrections.** With the real services (`e2e/src/monitoring/closed-periods.e2e.test.ts`), an adjustment and a backdated standard written to production each reach their closed day of the 30-day chart within the test's 60 s: through production's event, its span and performance's drop.

**At plant scale.** Measured on 2026-12-01 with `e2e/src/monitoring/closed-periods.measure.test.ts` under the compose limits, plant 460 over 30 days, the same file run once on `main` at bfabd11 (before) and once on this branch at eec42c5 (after), on mains power (battery status 2, charge 89 to 100 %). Every step starts after a refresh dropped every Redis pass, as a minute later does; durations from each request's `monitoring.read` line, one run each.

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

## 8. Approaches considered

How to stop computing closed periods again:

- **Keep closed pieces, drop them on change (chosen).** Long ranges are cut into closed pieces, kept until a change drops them, and a live tail. It reuses the pass, its load, its chunks and its lanes; only the key's lifetime and the cut are new. Corrections stay visible within 60 s through the announcements the services already send, plus the span they gain.
- **A longer lifetime on today's passes, without cutting.** It cannot work: the 30-day pass's key holds `to`, which moves every 30 s, so no two refreshes share it. Cutting is what makes a closed piece's key stable.
- **Compute each closed period when it closes, on a timer.** It would warm the store before anyone asks, but the monitoring design rules it out (section 2 there: no timer, an idle floor costs nothing), and the first read after a close costs one plant day or one shift, measured in section 7.
- **Check on every read whether a kept figure is still right**, from a fingerprint of its inputs (counts and latest `updatedAt` per source). Every refresh would read every source over the whole range again, which is the cost this design removes, and telemetry has no cheap fingerprint: a counter that does not change stores no sample.
- **Keep running totals updated by every write** (event-sourced counters). It would repeat the OEE and production calculation in an incremental form beside the real one, and a standard or a reason changed afterwards needs the full calculation anyway.

The technical choices inside the chosen approach (what a piece holds, where it is kept, how late samples are seen) are in sections 3 to 6, each with the alternatives it was measured against.

## 9. Decisions

Answered for the owner on 2026-12-01:

1. A reason's OEE flag, a policy or a standard changed afterwards recalculates the closed periods it reaches, within 60 s.
2. A lost announcement is caught by gap detection in `@mes/events`; a publisher restart counts as a gap; drops are lazy.
3. Scrap entries, adjustments, job-order starts and ends, and standards announce `workCenterId` and the span they touched, before and after; a deleted standard what it covered.
4. Late samples: compare before choosing (section 6.4 holds the comparison).
5. Land what stands on its own and is measured, and say what is left.

My calls, each open to the owner:

6. Kept passes are today's passes with their keys, kept for as long as their range can ask for them (section 3).
7. They live in MongoDB, not Redis (section 5).
8. Late samples are seen on `tag.value.recorded`, which performance already reads (6.4).
9. Performance reads its own stream for its stops, reasons and policies (6.3).
10. A kept production pass counts an adjustment at its start, never at its end (section 4).
11. Performance drops everything kept when it starts (6.6).

## 10. Testing

- **`@mes/events`**, against a real Redis:
  - every entry carries `publisher` and `seq`, increasing per stream;
  - the consumer reports a skipped `seq`, a second publisher on a stream, and a dead-lettered entry as gaps, and a redelivered entry as none;
  - an entry trimmed before the consumer read it is reported as a gap.
- **Production**: each event of 6.2 carries `affected`, before and after, in its service tests and its contract test.
- **Performance**, against a real MongoDB and Redis:
  - a kept pass is read back from MongoDB and never computed again within its lifetime, and is computed again after its `expiresAt`;
  - each row of 6.2 drops what it reaches and nothing else (the other work center, the other variant, the period outside the span stay);
  - a load that started before a drop does not write its pass back (6.5);
  - a late sample drops from its `occurredAt` on; a sample after the last kept `to` drops nothing;
  - a gap and a start drop everything; a failed drop stops the store being read until a full drop succeeds;
  - the 30- and 7-day charts built from kept pieces equal the charts computed whole on the same data, with adjustments on the day and shift boundaries, production outside shifts and a running job across midnight.
- **End to end** (`e2e/`): a scrap entry, a backdated standard and a late sample each change a closed day of the 30-day chart within 60 s.
- **Measured** (`pnpm test:measure`, plant 460, 30 days): the 30- and 7-day charts filling the store and then with it full, the Overview with the previous shift kept and at a shift change, and the screens together; the results go into `monitoring-baseline.md`.
