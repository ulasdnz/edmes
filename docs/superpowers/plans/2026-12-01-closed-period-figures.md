# Closed-Period Figures Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the figures of closed periods (plant days, shift occurrences, the previous shift, yesterday) until a change drops them, so the 7- and 30-day charts and the Overview stop computing closed periods again.

**Architecture:** Kept passes are today's passes with today's keys, written to a MongoDB collection with a lifetime taken from the range that reads them. Every change that can alter one announces the work center and time span it touched; performance drops what overlaps, lazily. `@mes/events` numbers every entry so a lost one is seen as a gap, which drops everything kept.

**Tech Stack:** TypeScript (NodeNext, `.js` imports), Express 5, Mongoose 9, ioredis 5, Redis Streams via `@mes/events`, Vitest 4 with testcontainers (MongoDB, Redis).

**Spec:** `docs/superpowers/specs/2026-12-01-closed-period-figures-design.md`

## Global Constraints

- Instants on the wire are ISO 8601 UTC with `Z` (`CLAUDE.md`, Date / Time).
- Events carry IDs for routing; a field that routes (here the time span) carries its value before and after the write (`CLAUDE.md`, Event Design).
- Every log call has an `event` field in dot notation; never `console`.
- Every Mongoose model uses `timestamps: true` and hides `__v` (`toJSON`/`toObject` transforms; `.select('-__v')` on lean reads).
- Tests use real MongoDB and Redis (testcontainers); never mock infrastructure; never change an expectation to match a broken implementation.
- No lifetime, cap or interval is invented: every `expiresAt` comes from the range that reads the pass (spec section 3).
- Commits: conventional, lowercase subject, ending with the `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` trailer.
- Run suites in the copied checkout outside OneDrive (`<scratchpad>/gates`, installed with `--config.package-import-method=copy`), one package at a time.

## Review Focus

1. A correction that lands while its period is being computed must not be written back as the old figure (spec 6.5): Task 4 pins it.
2. A drop that cannot reach MongoDB must leave nothing wrong readable: the store is distrusted until a full drop succeeds (spec 6.6). Task 4 pins it.
3. An adjustment exactly on a day or shift boundary is counted once in the 30- and 7-day charts (spec section 4): Task 7 pins it.
4. A running job order across midnight and production outside any shift add up to the same totals as the chart computed whole: Task 7 pins it.
5. A redelivered or reclaimed stream entry (pending recovery replays older `seq`s) is not a gap, and a dead-lettered one is: Task 1 pins both.

---

### Task 1: Gap detection in `@mes/events`

**Files:**
- Modify: `packages/events/src/publish.ts`, `packages/events/src/consumer.ts`, `packages/events/src/types.ts`, `packages/events/src/index.ts`
- Test: `packages/events/src/consumer.redis.test.ts`

**Interfaces:**
- Produces: every entry gets stream fields `publisher` (a `randomUUID()` drawn once per process) and `seq` (a per-stream counter in that process, incremented before XADD). `StreamConsumerConfig.onGap?: (gap: StreamGap) => Promise<void> | void` with `type StreamGap = { stream: string; publisher: string; reason: 'missed' | 'publisher_restarted' | 'dead_lettered'; missed?: number }`, exported from `@mes/events`.

- [ ] **Step 1: Write the failing tests** in `consumer.redis.test.ts` (real Redis, as the file's existing tests):
  - `publishEvent adds publisher and seq, seq increasing per stream`: two publishes to `s1` and one to `s2` → `seq` `1`,`2` and `1`, same `publisher`.
  - `reports a skipped seq as missed`: add entries by hand with `publisher=p seq=1`, then `seq=3` → `onGap` called once with `{ stream, publisher: 'p', reason: 'missed', missed: 1 }`, and both handlers still ran.
  - `reports a second publisher on a stream as publisher_restarted`: `p` seq 1, then `q` seq 1 → one gap `publisher_restarted`; the first entry seen after the consumer starts is no gap.
  - `a redelivered entry is no gap`: a handler that throws once for seq 2, then seq 3 arrives → no gap when seq 2 is reclaimed later.
  - `reports a dead-lettered entry`: a handler that always throws, `maxDeliveries: 2`, short reclaim intervals → `onGap` with `reason: 'dead_lettered'`.
  - `an entry trimmed before it was read shows as missed`: publish 30 with `maxLen 5` before the consumer starts reading after one baseline entry → a `missed` gap.
  - `entries without publisher and seq are never gaps`.
- [ ] **Step 2: Run** `pnpm --filter @mes/events test` → the new tests fail.
- [ ] **Step 3: Implement.** `publishEvent` appends `'publisher', PUBLISHER, 'seq', String(next(stream))`. The consumer records each entry's `seq` per stream and publisher when it is delivered (before the handler, so a failed handler is not a gap); `seq <= last` is a redelivery; calls `onGap` before the entry's handler, logs `events.consumer.gap` (warn) and never lets an `onGap` error stop the loop. `deadLetterAndAck` calls `onGap` with `dead_lettered`.
- [ ] **Step 4: Run** `pnpm --filter @mes/events test` and `pnpm --filter @mes/events build` → pass.
- [ ] **Step 5: Commit** `feat: number stream entries and report gaps to consumers`.

### Task 2: Production events carry the span they touched

**Files:**
- Modify: `production/src/jobs/events.ts`; `job-order.service.ts:267,307`; `scrap-entry.service.ts:52,146,155`; `quantity-adjustment.service.ts:48,126,135`; `product-standard.service.ts:129,200,235`; `product.service.ts:63`; `uom.service.ts:44`
- Test: the service tests beside each (they mock `jobs/events.js` and assert calls)

**Interfaces:**
- Produces payloads (ISO strings, `to: null` = still open):
  - `job_order.started { jobOrderId, workCenterId, affected: { from: startTime, to: null } }`; `job_order.ended { …, affected: { from: endTime, to: null } }`.
  - `scrap_entry.* { scrapEntryId, jobOrderId, workCenterId, affected }` with `affected` the union of the entry's `[startTime, endTime]` before and after the write.
  - `quantity_adjustment.* { adjustmentId, jobOrderId, workCenterId, affected }`, `affected` from the earlier to the later of the `time` before and after.
  - `product_standard.* { standardId, workCenterId, productId, affected }`, `affected` = `[validFrom, the next standard's validFrom for that product and work center)` or `to: null`; on delete, what it covered at delete time.
  - `product.updated { productId, uomChanged: boolean }`; `uom.updated { uomId, symbolChanged: boolean }`.
- Type: `export type Affected = { from: string; to: string | null }` in `production/src/jobs/events.ts`.

- [ ] **Step 1: Write the failing tests:** in each service test, the emit is asserted with the new argument, e.g. `expect(emitScrapEntryUpdated).toHaveBeenCalledWith(id, jobOrderId, workCenterId, { from: '2026-01-15T07:00:00.000Z', to: '2026-01-15T09:30:00.000Z' })` for an update that moves the entry from 07:00–08:00 to 09:00–09:30; a backdated start emits `{ from: <startTime>, to: null }`; a standard created between two others emits `to` = the next one's `validFrom`; `product.updated` asserts `uomChanged: true` only when `uomId` changed.
- [ ] **Step 2: Run** `pnpm --filter production-service test -- scrap-entry quantity-adjustment job-order product-standard product uom` → fail.
- [ ] **Step 3: Implement** the emit signatures and compute `affected` at each site from the document read before the write and the one after.
- [ ] **Step 4: Run** the same command and `pnpm --filter production-service typecheck` → pass.
- [ ] **Step 5: Commit** `feat: announce the time span production changes touched`.

### Task 3: Performance stop events carry the span they touched

**Files:**
- Modify: `performance/src/jobs/events.ts`; `planned-stop.service.ts:141,227,266,309,381,394`; `planned-stop-template.service.ts:280-281`; `unplanned-stop.service.ts:76,106-107,156,162,213,215,304,310,379,412,418`
- Test: `planned-stop.service.test.ts`, `unplanned-stop.service.test.ts`

**Interfaces:**
- Produces: `planned_stop.*` and `unplanned_stop.*` gain `affected: { from, to: null }`, `from` the earliest start the stop had before or after the write (`actualStartAt ?? plannedStartAt` for planned, `startAt` for unplanned). An open `to` is right for both: a stop's write can change kept periods from its start on, never before.
- Reuses `Affected` (define the same type in `performance/src/jobs/events.ts`).

- [ ] **Step 1: Write the failing tests:** a planned stop created backdated at 05:00 emits `affected: { from: '…T05:00:00.000Z', to: null }`; an unplanned stop whose start a correction moves from 08:00 to 07:30 emits `from` 07:30; a close emits its start.
- [ ] **Step 2: Run** `pnpm --filter performance-service test -- planned-stop unplanned-stop` → fail.
- [ ] **Step 3: Implement** the signatures and the call sites.
- [ ] **Step 4: Run** the same → pass.
- [ ] **Step 5: Commit** `feat: announce the time span stop changes touched`.

### Task 4: The kept-pass store

**Files:**
- Create: `performance/src/modules/oee/kept-pass.model.ts`, `performance/src/modules/oee/kept-passes.ts`
- Test: `performance/src/modules/oee/kept-passes.test.ts`

**Interfaces:**
- Model `KeptPass` (collection `kept_passes`): `key: string` (unique), `workCenterId: ObjectId`, `variant: 'full' | 'production'`, `from: Date`, `to: Date`, `parts: string` (JSON of the four parts), `tagIds: string[]`, `expiresAt: Date`; indexes `{ key: 1 }` unique, `{ workCenterId: 1, to: 1 }`, `{ expiresAt: 1 }` with `expireAfterSeconds: 0`; `timestamps: true`; `__v` hidden.
- Produces, in `kept-passes.ts`:
  - `type Reach = 'production' | 'full' | 'all'`
  - `type KeptDrop = { workCenterId: string | null; reach: Reach; from: Date | null; to: Date | null }` (`null` workCenterId = every one; `null` from/to = open)
  - `readKept(keys: string[], parts: PassPart[]): Promise<Map<string, Partial<PassResult>>>`
  - `beginKeptLoad(): number` and `endKeptLoad(since: number): void`
  - `writeKept(passes: Array<{ key: string; request: PassRequest; result: PassResult; tagId: string | null }>, since: number): Promise<void>`
  - `dropKept(drop: KeptDrop): Promise<void>`
  - `dropAllKept(reason: string): Promise<void>`
  - `lateSampleDrop(tagId: string, occurredAt: Date): KeptDrop | null`
  - `workCenterOfKeptTag(tagId: string): string | undefined`

- [ ] **Step 1: Write the failing tests** (real MongoDB):
  - `reads back the parts asked`, `a key not kept is absent`.
  - `drops only what overlaps`: kept day passes of A and B for days 1–3; `dropKept({ workCenterId: A, reach: 'all', from: day2 10:00, to: day2 11:00 })` → only A day 2 gone.
  - `reach production leaves full passes, reach full leaves production passes`.
  - `an open drop reaches every later pass`: `{ from: day2 10:00, to: null }` → A days 2 and 3 gone.
  - `a load that began before a drop does not write the dropped period` (`since = beginKeptLoad()`, `dropKept` overlapping, `writeKept(…, since)` → absent); `a drop that overlaps nothing the load writes lets it write`.
  - `a failed drop distrusts the store until a full drop succeeds`: stub `KeptPass.deleteMany` to reject once → `readKept` answers empty and `writeKept` writes nothing; after the retry `deleteMany({})` succeeds, reads work again; logs `oee.kept.distrusted` then `oee.kept.trusted`.
  - `lateSampleDrop`: after writing a pass of A with `tagIds: ['t1']` to `day2 00:00`, a sample of `t1` at `day1 23:00` gives `{ workCenterId: A, reach: 'all', from: day1 22:59:59.999, to: null }`; at `day2 00:00:30` gives `null`; an unknown tag gives `null`.
  - `dropAllKept empties the collection and forgets the tags and horizons`.
- [ ] **Step 2: Run** `pnpm --filter performance-service test -- kept-passes` → fail.
- [ ] **Step 3: Implement.** Drops are numbered; `writeKept` skips a pass any drop numbered above `since` overlaps (same work center or `null`, reach matching the variant, `pass.from < drop.to && pass.to > drop.from`, open ends unbounded). The drop log keeps an entry while a load begun before it is open. A rejected `deleteMany` sets `trusted = false` and retries `deleteMany({})` with `retryDelayMs` from `run-mode.decisions.js` until it succeeds. `writeKept` upserts with `bulkWrite` (`replaceOne`, `upsert: true`) and records each pass's tags and its work center's latest `to`. A sample's drop starts 1 ms before `occurredAt`, because a counter window `(from, to]` owns a sample at its `to`.
- [ ] **Step 4: Run** → pass.
- [ ] **Step 5: Commit** `feat: keep closed passes in mongodb and drop them by work center and span`.

### Task 5: `getPasses` reads and writes kept passes

**Files:**
- Modify: `performance/src/modules/oee/oee.compute.ts` (`PassRequest`, `computePass`), `performance/src/modules/oee/pass.cache.ts`
- Test: `performance/src/modules/oee/pass.cache.test.ts`, `performance/src/modules/oee/oee.compute.test.ts`

**Interfaces:**
- Consumes: Task 4's store.
- Produces: `PassRequest.keepUntil?: Date`, not part of the key. A request is kept when `keepUntil` is set, `to` equals `end` and `to` is in the past. Same-key requests keep the latest `keepUntil`.
- `computePass`: a `production` pass whose step is `'day'` or `'shift'` counts an adjustment at its `from` and not at its `to` (`closedEnd` false), in its summary and its bucket.

- [ ] **Step 1: Write the failing tests:**
  - `pass.cache.test.ts`: `a kept pass is read from MongoDB and not computed again after its Redis lifetime` (stub floor; compute once; drop Redis keys; second `getPasses` computes 0); `a kept pass expires at keepUntil` (the TTL field equals `keepUntil`); `a pass without keepUntil stays in Redis for 60 s as before`; `a live pass with keepUntil is not kept`.
  - `oee.compute.test.ts`: `a day production pass counts an adjustment at its from, not at its to`: adjustments at 00:00 of day 2 → in day 2's pass, not day 1's; the hourly live pass still counts one at its `to`.
- [ ] **Step 2: Run** `pnpm --filter performance-service test -- pass.cache oee.compute` → fail.
- [ ] **Step 3: Implement.** `getPasses` sends kept keys to `readKept` and the others to `readParts`, in parallel. `computeChunk` takes `since = beginKeptLoad()` before `loadContexts` and calls `endKeptLoad(since)` in `finally`. It writes the kept passes with `writeKept` (tag: `measuredTag(context.workCenter)?.tagId ?? null`) and the others with `writeParts`.
- [ ] **Step 4: Run** → pass, then the whole performance suite.
- [ ] **Step 5: Commit** `feat: read and write kept passes in the pass cache`.

### Task 6: Changes drop kept passes; the previous shift and yesterday are kept

**Files:**
- Modify: `performance/src/jobs/subscribers.ts`, `performance/src/modules/monitoring/range.ts` (export `plantMidnight` as `plantMidnightOf`), `plant.service.ts:195-205`, `work-centers.service.ts:301-307`, `oee.service.ts:120-130`, `oee.series.ts:85-100`
- Test: `performance/src/jobs/subscribers.test.ts` (create if absent), `plant.service.test.ts`, `work-centers.service.test.ts`, `oee.service.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces:
  - the consumer reads `events.production` and `events.performance` too, and has `onGap: () => dropAllKept('gap')`;
  - `initSubscribers` calls `dropAllKept('start')` before the consumer starts;
  - handlers turn each row of spec 6.2 into a `KeptDrop`. `affected` becomes `from`/`to`; an event without it drops the work center for all time. Reach: stops planned `all`, unplanned `full`; reasons `full` for every work center; a policy `full` for its work center, or every one for `workCenterId: null`; `work_center.updated` `all` for its work center; `tag.updated` `all` for `workCenterOfKeptTag(tagId)`; `product.updated` with `uomChanged` and `uom.updated` with `symbolChanged` `production` for every one; `tag.value.recorded` → `lateSampleDrop` before the run-mode routing.
  - keepUntil: the previous shift = the work center's current shift's `endsAt` (plant card, rows, `GET /oee?range=previousShift` when a current shift exists); yesterday = `plantMidnightOf(now, 1)` (`GET /oee` and the series).

- [ ] **Step 1: Write the failing tests:** each handler drops exactly its row (call the `__test__` streams' handlers with real kept passes in MongoDB, as `subscribers` tests do); a gap drops everything; `initSubscribers` empties the store; the plant card's second request after its Redis passes expired computes no previous-shift pass; `GET /oee?range=yesterday` twice across a Redis flush computes once.
- [ ] **Step 2: Run** `pnpm --filter performance-service test -- subscribers plant.service work-centers.service oee.service` → fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → pass, then the whole performance suite.
- [ ] **Step 5: Commit** `feat: drop kept passes on change and keep the previous shift and yesterday`.

### Task 7: The 7- and 30-day charts read kept pieces

**Files:**
- Modify: `performance/src/modules/monitoring/production.service.ts:83-140` (`chartPlan`)
- Test: `performance/src/modules/monitoring/production.service.test.ts`

**Interfaces:**
- Consumes: Task 5's `keepUntil`, Task 6's `plantMidnightOf`.
- Produces: `last30Days` requests, per work center, each closed plant day (`production`, `'day'`, `keepUntil = plantMidnightOf(day.from, 30)`) plus today's hourly pass (the `today` chart's key: `from` plant midnight, `to` now, `end` next midnight, `'hour'`). `last7Days` cuts each work center's range into its occurrences and the gaps between them. Each ended piece is `production`, `'shift'`, `shiftOccurrences: [occurrence]` (none for a gap), with `keepUntil = plantMidnightOf(new Date(piece.to.getTime() - 1), 7)`, or the next plant midnight for a piece cut at the range's start. The piece holding now is live, its `end` the occurrence's end (a gap's: the next occurrence's start, else the range's end).

- [ ] **Step 1: Write the failing tests** against a seeded floor over three days (planned stops, scrap across midnight, adjustments at 00:00 and at a shift boundary, a job running across midnight, a job outside every shift):
  - `the 30-day chart from kept pieces equals the chart computed whole`: build the expected series with a single pass per work center over the range (as before this change, through `getPasses` with the old request) and compare buckets and totals to 1e-9.
  - `the 7-day chart from kept pieces equals the chart computed whole`, the same way, with production outside shifts in the totals and not in any bucket.
  - `a second read computes only the live pieces` (`countPass` = work centers × live pieces).
- [ ] **Step 2: Run** `pnpm --filter performance-service test -- production.service` → fail.
- [ ] **Step 3: Implement** `chartPlan`'s two branches.
- [ ] **Step 4: Run** → pass, then the whole performance suite.
- [ ] **Step 5: Commit** `feat: build the 7 and 30 day charts from kept pieces`.

### Task 8: End to end, measured, documented

**Files:**
- Modify: `e2e/src/monitoring/monitoring.e2e.test.ts`, `e2e/src/monitoring/monitoring.measure.test.ts`, `e2e/src/support/monitoring.ts` (`dropLivePasses`), `docs/performance/monitoring-baseline.md`, `docs/superpowers/specs/2026-11-25-monitoring-read-api-design.md` (section 5's table and bullets point to the new spec), `docs/superpowers/specs/2026-12-01-closed-period-figures-design.md` (section 7)

- [ ] **Step 1: Write the failing e2e test** `a correction reaches a closed day of the 30-day chart within 60 s`: read the 30-day chart, add a scrap entry to a job order of two days ago, and expect that day's `scrap` to rise in a read within 60 s. Do the same for a backdated standard (its day's `plan` changes).
- [ ] **Step 2: Run** `pnpm test:e2e -- monitoring` → pass (Tasks 2 to 7 already make it pass; if it fails, the failure is the bug).
- [ ] **Step 3: Measure** `pnpm --filter e2e-tests exec vitest run --config vitest.measure.config.ts monitoring/monitoring` under the shared lock, with "cold" now meaning live passes dropped and kept ones kept, plus a fill run with the store empty; record the 30- and 7-day charts, the Overview with the previous shift kept and right after a drop of it, and `kept_passes`' size.
- [ ] **Step 4: Write** the numbers into the baseline doc's new section "Closed periods kept" and the spec's section 7.
- [ ] **Step 5: Commit** `docs: measure the charts and the overview with closed periods kept`.
