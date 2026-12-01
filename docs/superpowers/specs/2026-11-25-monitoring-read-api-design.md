# Monitoring Read API — Design

**Date:** 2026-11-25, revised 2026-11-27 for the Overview the owner changed that day, 2026-11-28 for the owner's decisions on plant OEE and the production chart, and 2026-12-01 for Rulings 54–61 (section 9).
**Status:** Accepted 2026-11-29, measured on the real services; the duration budgets are in section 8.
**Related:** `2026-11-25-dual-frontend-architecture-design.md` (backend change B12). Design reference: the "Edmes Web App" canvas, boards Overview (`Main`), Live floor, Wall display and OEE analysis, as read on 2026-11-27.

## 1. Problem

What the screens show:

- **Overview.**
  - Cards, always for the current shift: plant OEE and its three factors, each beside the previous shift's value; the biggest loss; the work centers by state, with the planned stops that overran.
  - A production chart: good output against plan, in hourly, shift or daily steps, cumulative or step by step. For the current shift it also shows the target and the forecast at the current pace. There is no "Behind plan" status and no comparison with the previous shift (owner, 2026-11-28).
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

Who sees what (owner, 2026-11-28):

- **Plant figures** (`monitoring/plant`, `monitoring/production`) cover every active physical work center of the plant, whatever work centers the caller is assigned to. They need one permission, `readPlantMetrics` ("Read Plant Metrics"). It is a data permission, not a screen one: the project has no per-screen permission codes.
- **Work center figures** (`monitoring/work-centers`, `GET /oee`, `GET /oee/series`) cover only the caller's work centers, each section with its own permission. They show single work centers and lead to actions (assign a reason, close a stop) that the stop endpoints allow only on the caller's work centers.

### 3.1 `GET /api/v1/monitoring/work-centers`

| Query | Meaning | Default |
|---|---|---|
| `workCenterIds` | Comma-separated ids. Ids the caller cannot see, virtual work centers and archived work centers are left out of the answer (archived ones: Ruling 56, as in the plant's scope). | Every active physical work center the caller can see |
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
  - A job order always has a standard (3.2). The job order's `targetQuantity` is not a shift target and is not used for it.
  - `jobProduced` is produced since the job order started; it drives "18,400 / 24,000 pcs".
  - `pace` is the row's pace mark. It lives here, not in `job`, because it needs `jobProduced`. It costs no read, only arithmetic on figures the row already has:
    - `not_started` when `jobProduced` is 0;
    - `null` when the job order has no `dueAt`;
    - otherwise rate = `jobProduced ÷ (now − startTime)`, finish = now + (`targetQuantity − jobProduced`) ÷ rate, and the mark is `on_pace` when finish ≤ `dueAt`, `behind` when it is later.
    - Example: started 07:10, 10:42 now, 6,150 of 20,000 made → 29.0 per minute; the remaining 13,850 take 7 h 57 min, so it finishes at 18:39; with `dueAt` 18:00 the mark is `behind`.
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
- `meta.shifts`: the distinct current shifts of the answered work centers, with how many work centers run each. The Live floor's header line comes from it; the Overview's comes from `monitoring/plant`. Present when the caller has `readSchedules`.

Error codes of a section:

- `monitoring.section_unavailable`: a dependency did not answer;
- `auth.insufficient_permissions`: the caller lacks the section's permission;
- `monitoring.no_context`: the work center has no current shift, for the sections with a period;
- `error.tag_kind_mismatch`: the tag bound for the work center's productivity mode is of another kind (a count-based work center bound to a speed tag, or the reverse), for the sections with a period. It is a fault of the binding that lasts until the binding is changed, not an outage, so it has its own code; the performance service logs it once per load (`oee.tag_kind_mismatch`, with `workCenterId` and `tagId`).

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

The Overview's production chart: good output against plan, step by step, for every active physical work center of the plant. It is computed on request from the data the OEE calculation already loads. Nothing is stored, so late scrap, adjustments and delayed telemetry show at the next refresh.

| Query | Meaning |
|---|---|
| `range` | `currentShift`, `today`, `last7Days` or `last30Days` (required). Each range has a fixed step (owner, 2026-11-28); there is no second picker. |

```json
{
  "data": {
    "range": { "name": "currentShift", "from": "2026-11-23T03:00:00.000Z", "to": "2026-11-23T07:42:00.000Z", "end": "2026-11-23T11:00:00.000Z" },
    "step": { "kind": "time", "seconds": 1200 },
    "series": [
      {
        "uom": "pcs",
        "buckets": [{ "from": "2026-11-23T03:00:00.000Z", "to": "2026-11-23T03:20:00.000Z", "label": null, "good": 700, "plan": 800, "scrap": 12 }],
        "totals": { "good": 10620, "plan": 11280, "scrap": 515, "planMinutes": 282, "planAtEnd": 19200, "forecastAtEnd": 18077 }
      }
    ],
    "asOf": "2026-11-23T07:42:00.000Z",
    "errors": []
  }
}
```

Per work center and bucket:

- **`good`** = produced + adjustments − scrap.
  - `produced` counts only while a job order runs: the counter readings at the edges of the job windows inside the bucket (section 4.1), so setup and trial counts outside a job order are not output.
  - An adjustment falls in the bucket of its time.
  - A scrap entry that spans several buckets is split by overlap, as the OEE quality calculation splits it.
  - All scrap counts, whatever its reason. A scrapped piece does not fill an order; "does not affect OEE" says whose fault it was, not that the piece is usable.
- **`plan`** = `idealOutputPerMinute` × (job time in the bucket − planned stops in the bucket) ÷ 60. Unplanned stops stay in (owner, 2026-11-28: keep downtime in), so the plan reads no unplanned stop and no OEE factor. A job order always has a standard: it cannot be created or started without one (`production/src/modules/job-order/job-order.service.ts:73`, `:244`).
- **`scrap`** is returned on its own so the screen can show it only when it is above zero.

Ranges and their steps (owner, 2026-11-28). The aim is about 24 to 30 points, so the line looks smooth without losing detail.

| Range | Period | Step | Drawn as |
|---|---|---|---|
| `currentShift` | the earliest start to the latest end of the work centers' current shifts | the period ÷ 24, from its start: 20 min for 8 h, 25 min for 10 h, 30 min for 12 h | cumulative; with target and forecast |
| `today` | plant midnight to midnight | 1 hour | cumulative |
| `last7Days` | the six previous plant days and today | one bucket per shift occurrence, and one per stretch outside the shifts (Ruling 57) | each step's own production and plan |
| `last30Days` | the 29 previous plant days and today | 1 plant day | each day's own production and plan |

- Steps are fixed from the start of the period, never from the time elapsed. Earlier points keep their times between refreshes, and only the last point (now) moves.
- Shift occurrences come from each work center's own calendar, whatever their length. One day may have a single 10-hour shift and another two 12-hour shifts; the number of points follows the calendars.
- Work centers on different shift definitions (Morning 06:00–14:00 beside Day 07:00–19:00) give separate buckets, each labelled in `label` with its shift name and date.
- In `last7Days`, each part of the range that none of a work center's shift occurrences covers (before the first, between two, after the last) is a step of its own with `outsideShifts: true`, labelled with the plant date it starts on: a night from 14:00 on the 20th to 06:00 on the 21st is one step labelled `2026-11-20`. The shift occurrences' steps carry `outsideShifts: false`; the other ranges' buckets have no `outsideShifts`. So overtime and a job order left running through a night show, and one work center's steps add up to its totals (Ruling 57). Steps outside the shifts of different work centers that start at the same time on the same date are one step, as occurrences of one shift are.
- In `last7Days`, after the work centers are added up, a step outside the shifts whose `good`, `plan` and `scrap` are zero in every unit is left out of every series. A step with plan and no good stays: a job order running overnight without output is a loss the manager must see. Every shift occurrence keeps its step, even when it is zero in every unit, as the canvas draws one bar per occurrence (Ruling 57).
- A day without a shift has zero plan and zero production in `last30Days`.
- In `currentShift`, each work center counts only inside its own current shift.
- The API returns each bucket's own values. The screen adds them up for the cumulative ranges.
- `step` in the answer is `{ kind: 'time', seconds }`, `{ kind: 'day' }` or `{ kind: 'shift' }`.

Units:

- `series` has one entry per unit of the products made in the range. A work center that changes product within the range adds each job order to its own unit's series.
- Each series' `planMinutes` is its plan in time: plan ÷ `idealOutputPerMinute`, summed. It says how much production time the range plans for that unit.
- How the screen shows several units (owner, 2026-11-28):
  - The chart draws one unit at a time. A unit picker (Pieces · Metres · Boxes) sits beside the range picker, and it shows only when the range has more than one unit, so a single-unit plant never sees it.
  - The default unit is the series with the largest `planMinutes`; the viewer's choice is remembered in the browser.
  - The header's figures list every unit's totals side by side ("Pieces 10,620 / 11,280 · Metres 3,120 / 3,300 · Boxes 2,960 / 3,000"), whichever unit is drawn.
  - There is no unit-free line. Good output time over planned time is close to OEE by definition, so such a line would repeat the OEE card.

Totals and forecast:

- `planAtEnd` and `forecastAtEnd` are given for `currentShift` only; for the other ranges they are `null`.
  - `planAtEnd` = the plan to now, plus, for each running job order, its standard rate × its planned time from now to its work center's shift end, minus the planned stops already on record in that time.
  - `forecastAtEnd` = `planAtEnd × good ÷ plan`. The canvas's own numbers follow this rule: 10,620 / 11,280 × 19,200 = 18,076.6.
  - While the plan to now is 0 (the shift has just started, or all job time so far is in planned stops), `forecastAtEnd` is `null`: there is no pace to carry forward yet.
- The API returns numbers only; there is no "behind" status in it.
- When no work center has a shift running now, `range=currentShift` answers 200 with `range: null`, `step: null` and `series: []`.
- The chart's planned time is job time minus planned stops, whatever their reason, with every unplanned stop kept in (owner, 2026-11-28: keep downtime in). The plan line answers "what was scheduled to be produced". It is not limited to shifts: a job order left running through a night without a shift adds plan, as it already lowers availability.
- It differs from the OEE's planned time on purpose (Ruling 61). The OEE's planned time follows reason classification: it takes out every stop, planned or unplanned, whose reason does not affect OEE (`affectsOee: false`) and keeps in every other stop as downtime that lowers availability; it answers "how was planned time lost". So the two differ where a planned stop's reason affects OEE (the chart takes it out, the OEE keeps it as downtime) and where an unplanned stop's reason does not (the chart keeps it, the OEE takes it out). Production passes read no unplanned stop to bring them together.
- The chart is one part. When a dependency it needs does not answer (the load fails, or a batch call the passes need fails), it answers 503 `monitoring.section_unavailable`: complete or absent while a dependency is down.
- A work center whose own pass fails while the load succeeded (its tag cannot measure its mode, `error.tag_kind_mismatch`, or its computation fails, `monitoring.section_unavailable`) is left out, and the chart covers the work centers that computed (owner, 2026-11-29: "Kalanlarla göster", show it with the rest). `data.errors` names the ones left out, one entry per code: `{ part: 'production', code, workCenterIds }`, with `message`. It is `[]` when nothing is left out. One machine whose binding is wrong never takes the plant's chart down.

Cost: the chart is built from production passes (section 4.3). They load job windows, standards, planned stops, scrap entries and adjustments, and make one telemetry call with a counter reading at each bucket edge. They never load unplanned stops and compute no OEE factor.

Permission: `readPlantMetrics`.

### 3.3 `GET /api/v1/monitoring/plant`

The Overview's plant cards: the OEE card, the work-centers-by-state card and the header line. It covers every active physical work center of the plant, whatever the caller's assignments. No virtual work center takes part (owner, 2026-11-27: the manufacturer wants the real value produced in the factory, and a virtual work center would count its contributors a second time).

- The answer is `{ data: { oee: { current, previous, workCenterCount }, states, shifts } }`:
  - `oee.current`: the status, the four ratios and `asOf`, over the work centers that have a current shift, each inside its own shift;
  - `oee.previous`: the same work centers as `oee.current`, each over its own previous shift, or `null`. A work center with no shift now stays out of both, so the comparison covers the same set;
  - `oee.workCenterCount`: how many work centers were composed (a work center left out because its own pass failed is not counted, see below);
  - when no work center has a current shift, `oee.current.status` is `no_context`;
  - `states`: `{ running, unplanned_stop, planned_stop, idle, total, overrunPlannedStops }`, counted with 4.5's rule from the same batched reads as 3.1's `state` and `stops`. `overrunPlannedStops` counts the active planned stops past their `plannedEndAt` at `asOf`;
  - `shifts`: the distinct current shifts with how many work centers run each, for the header line.
- **Composition: the plant as one work center, measured in time.** Each factor is summed from the work centers' own figures, never averaged from their percentages:
  - availability = Σ run time ÷ Σ planned time (`effectiveRunTimeMs`, `oeeEligibleTimeMs`);
  - productivity = Σ (job ratio × job run time) ÷ Σ job run time, over every job order of every work center. A ratio above 1 is capped at 1 when the policy does not allow productivity over 100%. This is the policy's `run_time_weighted_ratio` rule carried across work centers, and it is the only rule that works across units;
  - quality = Σ (work center quality × its net run time) ÷ Σ net run time, where net run time = Σ job ratio × job run time;
  - OEE = availability × productivity × quality, which equals good output time ÷ planned time.
  - A factor with no weight is `null`, not 0 (Ruling 60): productivity is `null` when Σ job run time is 0, quality `null` when Σ net run time is 0. OEE is 0 when availability or productivity is 0, as there is no good output (job time with no run time, or run time that made nothing, is a real loss); availability × productivity × quality when all three are numbers; and `null` otherwise. A 0% productivity or quality with nothing run would read as bad production and make the biggest loss arbitrary. `status` keeps its meaning: `no_context` means no planned time, and then productivity and quality are `null` while availability and OEE stay 0.
- **Edge cases:**
  - A work center without a job order in its shift has no planned time and adds nothing to any sum. It does not pull the plant down. When no work center has a job order, `current.status` is `no_context`, never 0%.
  - Several job orders in one shift each enter with their own run time and ratio, clipped to the shift.
  - A job order with job time but no run time (the machine stopped all along) lowers availability (a real loss) and adds no weight to productivity or quality.
  - A job order with run time but no output enters productivity with ratio 0 and its run time: the machine ran and made nothing, a speed loss.
  - A job order whose productivity cannot be calculated (no product standard applies to it, for example) is left out of productivity's weights: its run time leaves Σ job run, so a missing standard does not drag the plant's productivity down. Availability and quality do not change (its ratio would be 0, so it never added to net run time). The answer names the work centers whose current-shift productivity left out such a job in one `errors` entry, `{ part: 'oee', code: 'monitoring.productivity_not_calculable', workCenterIds }`, so someone sees which machines lack standards (Ruling 59). It is not a failure: `oee` is still composed, and the entry is not logged.
  - Work centers on different shifts each count inside their own shift; their times add up.
  - A machine that ran for 2 minutes weighs 2 minutes, not as much as one that ran 4 hours. That is why the plant OEE is not the average of the rows.
- The composition reads the work centers' passes that 3.1 already calculates, and calculates nothing else.
- The biggest loss is the lowest factor among those that are numbers; the client picks it.
- The three parts are isolated like 3.1's sections: a part whose dependency does not answer is `null`, with `{ part, code: 'monitoring.section_unavailable' }` in `errors`, and the answer is still 200. For a dependency that is down the figure is complete or absent: the load failing, or a batch call the passes need failing, leaves `oee` `null` (or only `previous`, when only the previous shift's passes failed).
- A work center whose own pass fails while the load succeeded (its tag cannot measure its mode, `error.tag_kind_mismatch`, or its computation fails, `monitoring.section_unavailable`) is left out of `oee.current` and `oee.previous`, which are composed over the work centers that computed (owner, 2026-11-29: "Kalanlarla göster", show it with the rest). `errors` gets one `{ part: 'oee', code, workCenterIds }` entry per code, over both shifts. `oee.workCenterCount` keeps its meaning: the work centers composed into `current` (those with planned time in their current shift), so a work center left out is not counted. When every work center with a shift now is left out, `oee` is `null`, with those entries. `states` and `shifts` do not change.
- Permission: `readPlantMetrics`.
- The canvas card's "Not available yet / Create virtual work center" state no longer applies. The card shows `no_context` instead.

### 3.4 `GET /api/v1/oee` and `GET /api/v1/oee/series`

- `GET /oee` keeps its contract. It accepts `range` = `currentShift`, `previousShift`, `today` or `yesterday` in place of `from`/`to`; exactly one of the two forms is valid.
- `GET /oee/series?workCenterId&range=currentShift|today|yesterday` returns the total and one result per plant-local hour (at most 24, 25 on a day the clocks go back), the last one partial. The OEE analysis screen uses it.
- Both take physical and virtual work centers. A virtual work center's `currentShift` and `previousShift` are each contributor's own (Decision 14).
- When the named shift does not exist (no shift running now, or no earlier shift in the calendars), both answer 200 with `range: null` and every status `no_context`; the series has empty `buckets`. That is the OEE analysis board's "No context" state, not a client error.
- When the tag bound for a work center's productivity mode is of another kind and the period holds a job order, both answer 409 `error.tag_kind_mismatch`, not 503: the binding must be fixed, retrying does not help.
- Both return each factor's unrounded `ratio` and its figures, beside today's fields:
  - availability: `{ plannedMs, runMs, downtimeMs, excludedStopMs }`;
  - productivity: `{ actualOutput, idealOutput, jobs: [{ jobOrderId, runMs, ratio, actualOutput, idealOutput }] }`;
  - quality: `{ total, good, oeeScrap, excludedScrap }`.
- A virtual work center's figures follow its rule (owner, 2026-11-28): under `primary_work_center` they are the primary contributor's figures; under `average` and `weighted` they are `null`, in the total and in every bucket, because those ratios do not sum from figures and a shown figure must match the shown ratio.
- These figures are calculated today and then dropped, and the percentages are rounded to whole numbers (`toPercentage`, `oee.service.ts:68`). The OEE analysis screen shows 78.2% and "Run time 4 h 02 min of 4 h 24 min scheduled", so both changes cost nothing and are needed there. There is no flag: the figures are small and always calculated anyway, and a flag would add a second cache key and a second test path.

## 4. How a request is computed

### 4.1 Window summaries in constant time (telemetry)

- **Counter.** The produced quantity of a window depends only on three things in `computeWindow`: the first sample in `(from, to]`, the last sample in it, and the reset samples inside it. They are read by index:
  - the first and the last sample through `occurredAt`;
  - the resets through a partial index on `occurredAt` where `reset: true`;
  - the baseline only when the first sample has no `prevValue`.
  - The result is identical to today's; the test compares both implementations on generated sample streams.
  - A tag's first sample, with no `prevValue` and no baseline, opens the window from its own value, so only the rise after it counts, still flagged `missing_baseline` (Ruling 58). A new tag that first reports 125,000 and rises to 125,600 in the window counts 600, not its lifetime counter. Parts made between the counter's start and its first reading are not counted.
  - A reset sample adds the peak before the drop only when the post-drop sample (its `prevTs`) lies after `from`: a window that starts exactly on the post-drop sample does not add the old peak again, which the window before already closed with (Ruling 58). Two windows split at that sample then never sum above the window over both.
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

A **pass** is one work center, one period and its buckets. It comes in two variants:

- `full`: OEE, production, timeline.
- `production`: production and plan only. It loads no unplanned stops and computes no OEE factor; it serves the chart's other ranges.

- Its result is stored in four parts, so that a reader fetches only what it shows:
  - `summary`: the OEE ratios and the production figures;
  - `timeline`;
  - `buckets`;
  - `detail`: the full public OEE result.
- A request reads all the keys it needs at once and computes only the missing ones, all together in one load. When a pass for a key is already running, the request waits for it instead of starting another.
- The current-shift pass serves:
  - the rows (`summary`, `timeline`);
  - `monitoring/plant` (`summary`);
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
| A pass over a live period (current shift, today, the piece of the last 7 days holding now) | 30 seconds | Expiry |
| A kept closed pass: the previous shift, yesterday, each closed day of the last 30 days, each closed shift occurrence or time between two of the last 7 days | Until its range stops asking for it (`2026-12-01-closed-period-figures-design.md`, section 3) | A change that reaches it (that spec, section 6) |
| Any other pass over a closed period (a past `from`/`to`) | 60 seconds | Expiry |

- **OEE is calculated on demand, not on a timer.** An idle floor costs nothing. Ten screens asking at once cost one pass per work center.
- For a live period, `to` is "now" rounded down to the 30-second boundary, so every viewer in that window shares one key.
- A correction (a standard, a scrap entry or an adjustment entered after the fact) shows within one cache lifetime: at most 30 seconds for a live period, 60 seconds for a closed one. Passes in Redis are not dropped on corrections (owner, 2026-11-28); kept closed passes are, as the change's announcement arrives (`2026-12-01-closed-period-figures-design.md`).
- The keys are `pass:v3:{workCenterId}:{variant}:{step}:{fromIso}:{toIso}:{endIso}:{part}`, under the service's Redis prefix. `end` is in the key because the plan to the end of the period depends on it; without it a shift that starts at midnight would share its current-shift value with `today`. `full` passes for the current shift, today and yesterday always use hourly buckets, so `GET /oee`, the series and the monitoring sections share one key per work center. The version segment (`v2` since Ruling 57 added the steps outside the shifts, `v3` since Ruling 59 left jobs that cannot be calculated out of the composition) means a change in the calculation never reads old entries. The same key, the version included, names a kept closed pass in MongoDB (`kept_passes`).
- If the measurement shows that the first request after a 30-second boundary waits too long at 400 work centers, serving the previous value while the next is calculated is the next step. It is not built before the numbers ask for it.
- Long ranges load in chunks bounded by measured memory (owner, 2026-11-29; Ruling 33): a load's passes are split by weight, work centers × days of period, so one chunk takes the heap to at most half of what Node gets in the compose container; short ranges stay one load. Each chunk's passes are written as it ends and its loaded data is released before the next. Closed days and shifts are kept until a correction since 2026-12-01 (`2026-12-01-closed-period-figures-design.md`); closed hours are not.
- The same bound holds for the whole process (owner, 2026-11-30; Ruling 40): the weights of every load holding loaded data at the same moment, summed, stay within it. A load (a chunk of a long range is one) waits until its weight fits, in arrival order, from before its first downstream call until its loaded data is released, on success and on failure. A load heavier than the bound runs alone. Each chunk takes and releases its weight on its own, so nothing waits for weight while holding some. Requests in different 30-second windows never share a load, so two viewers of the 30-day chart take turns chunk by chunk instead of stacking their heaps.
- Part of the bound is the current shift's lane (owner, 2026-11-30, "Live floor'a yer ayır"). A pass's lane follows its period, not the endpoint that asked for it (2026-12-01, closing Ruling 47's residual): a pass whose period is its work center's current shift, from the shift's start to its end, as the service last read it, loads in the lane, whoever asks for it (the Live floor, the plant card's current figures, the chart's `currentShift`, `GET /oee` and `/oee/series` with `range=currentShift`). So a request that shares such a pass never waits behind history, whichever request started it. Every other pass is a history load (the previous shift, `today`, `yesterday`, `last7Days`, `last30Days`, a `from`/`to`). A request whose passes fall in both lanes starts one load in each. Current-shift loads never wait behind history loads. History loads together hold at most the bound less a reserve, and are cut into chunks no heavier than that; current-shift loads may use any free room, the reserve included, and keep arrival order among themselves; the total stays within the bound. The reserve is what a current-shift load over the plant weighs at its shift's end: the lengths, in days, of the current shifts the service has read (every current-shift reader reads its work centers' shifts first; the plant card and the chart's current shift read every active physical work center's), summed. Nothing extra is read for it. Each history chunk is cut when its turn comes, with the reserve as it is then. After a restart, or as a shift changes, the reserve holds only the work centers read since, so a history chunk cut before a current-shift reader has read its shifts may take the room that reader's load needs: the load waits for the chunks already cut and holding weight when it arrives, and the chunks cut after its read leave it room. Long charts take somewhat longer (more chunks).
- A pass that reaches back before the current shift into it (a `GET /oee` `from`/`to` up to now; `today` when the shift started after plant midnight) loads whole as history (2026-12-01).
  - It shares no key with a current-shift reader (its `from` and `end` differ from the shift's), so only its own request waits for it.
  - Splitting it at the shift's start would compose two passes in time: a different calculation, since a job, a stop or an hour bucket across the start would be cut in two.
  - Loading it whole in the lane would let a load of any length (a `from`/`to` has no limit) take the room the reserve keeps for current shifts, and the current-shift loads that arrive after it would wait for it, in arrival order.
  - Measured beside the long loads (`docs/performance/monitoring-baseline.md`, "With the lane following the pass"): such a request over the previous shift and the current one waited 38 and 39 s for history's room. In the same runs the passes of `GET /oee` for the current shift and of the Live floor were loading within 0.8 s of their requests.
- After an outage in one chunk (its load failed, or a summaries call it read failed), the chunks not yet started never load; their passes fail with the same outage. The read answers once the failed call's deadline has passed and sends the struggling service no more calls.
- The bound was measured on a history with, per work center-day, 6 job orders, 42 unplanned stops, 3 planned breaks, 12 scrap entries and 6 adjustments (`e2e/src/support/seed-history.ts`: three 8-hour shifts, two job orders and one break a shift, a 3-minute stop every 30 minutes of job time outside the break, two scrap entries a job order and an adjustment per ended one). Memory per work center-day grows with that density: a plant with denser history, such as a short-run job shop, needs the bound measured again.

## 6. How the screens use it

**Overview: four requests on load**, besides the socket:

1. `monitoring/work-centers?include=state,stops`, for the caller's work centers. From it the client takes the urgency order and the open stops table.
2. `monitoring/work-centers?workCenterIds=<the 8 most urgent>&include=job,production,oee,oeePrevious,timeline,operators,signal`.
3. `monitoring/plant`: the OEE card, the counts by state with the overrun stops, and the header line, for the whole plant.
4. `monitoring/production?range=currentShift`. Switching the range refetches only this request.

How it stays current:

- **An event for work center X:** request 1 again for X alone, and request 3, which is a set of batched indexed reads plus cached passes (throttled per query). If the 8 most urgent change, request 2 for the newcomers only.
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
  - each section's duration;
  - the longest the event loop was held while it ran (`eventLoopDelayMaxMs`) and each service's slowest call (`downstreamMaxMs`).
- Each load (each chunk of a long range) logs `event: 'oee.loaded'` with its stage durations, the number of work centers, its weight in work center-days and the heap before and after it.
- Each call to another service ends at a deadline (`performance/src/lib/internal-api/deadlines.ts`); a timeout counts as that service unreachable.
  - The deadlines are sized from measured runs with the screens open together (owner, 2026-11-30: "Eşzamanlı ölçümle boyutla"; Rulings 52 and 53): twice the larger of the slowest uncut call performance saw and its longest event-loop hold, rounded up to two figures. They are re-measured, and may go down, only when the code that holds performance's event loop changes (owner, 2026-12-01); otherwise never lowered.
  - Performance's synchronous work runs in slices of the event loop (`performance/src/lib/slices.ts`), so its longest hold was 1,498 ms in the runs after the slices (5,214 ms before).
  - A call in flight during such a hold is seen as at least the hold.
  - Values (2026-12-01, after the slices): production 46,000 ms, telemetry 24,000 ms and work-center 6,900 ms, set by their slowest calls (22,692, 11,799 and 3,418 ms); user 3,000 ms, set by the hold, above twice the operators' names call during a login burst (1,318 ms). Production's slowest call comes from production at 0.5 CPU serving the history chunks; it is measured again once the store of closed-period figures lands.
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

The budgets, measured on 2026-11-29 under the compose limits (0.5 CPU and 512 MB a service) over 30 days of history for a plant of 460 work centers (`docs/performance/monitoring-baseline.md`, "After, under compose limits", which gives the rule: twice the slowest of four runs, two significant figures):

| Measure | Before | Budget |
|---|---|---|
| The Live floor's request, 10 / 50 / 400 tiles, cold | 347 / 1,261 / 12,358 ms (per-tile requests, without limits) | 820 / 3,200 / 19,000 ms |
| The same, warm | — | 600 / 150 / 1,100 ms |
| One `GET /oee` over a past `from`/`to`, the first request | 67 to 114 ms (without limits) | 600 ms |

The Overview's four requests and the production chart's ranges have no Before figure and no budget. Under the limits, at 400 work centers in a plant of 460: the Overview's cold load took 11.0 to 21.2 s and its warm one 0.45 to 0.67 s; `last7Days` cold 12.7 to 21.4 s; `last30Days` cold 52.6 to 90.0 s, longer than a live pass's 30 s, so it is computed again at every refresh.

Measured without limits (Node processes, thin seed), the earlier budgets were 280 / 810 / 3,200 ms cold and 66 / 90 / 230 ms warm for the Live floor, and 230 ms for `GET /oee`; the Overview's cold load took 1.3 to 2.6 s. They are replaced by the table above.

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
- **2026-11-28:**
  - the chart's plan is the standard rate × planned time, with unplanned downtime kept in ("keep downtime in");
  - a plan built from the job orders' dates was dropped: there is no planned end and no job order sequence per work center, so spreading job orders over shifts would give invented numbers;
  - the chart shows plan against production in hourly, shift and daily steps, computed on request with nothing stored;
  - no comparison with the previous shift on the chart, and no "Behind plan" status;
  - a job order always has a product standard;
  - the plant OEE composition is for this design to work out, from the per-work-center results (3.3 holds it);
  - the OEE card has no hourly bars; the hourly OEE of one work center stays on the OEE analysis screen;
  - the rows keep the pace mark, with the rule in 3.1 (it is a few arithmetic steps on figures already read);
  - the chart offers Current shift, Today, 7 days and 30 days, each with a fixed step of about 24 to 30 points (3.2). Shift steps follow each work center's own calendar, whatever the shifts' lengths;
  - plant figures (the OEE card, the counts by state, the chart) cover the whole plant and need only `readPlantMetrics`, not the caller's work center assignments. Rows, open stops and the Live floor keep the caller's work centers and section permissions (start of section 3). This replaces the 2026-11-26 rule that opened the whole Overview to anyone holding one monitoring section permission;
  - refusing stops on virtual work centers is a separate, later task;
  - several units: a unit picker that shows only when there is more than one unit, defaulting to the unit with the largest planned time, with every unit's totals in the chart header (3.2);
  - production outside shifts counts (overtime must show), and so does its planned time, as the OEE calculation does today; OEE is not inflated by overtime.
- **2026-12-01** (the owner asked the controller to settle the eight open questions by one test: which option gives the customer data that really serves them, in the most performant reasonable way; Rulings 54–61):
  - Ruling 54: A1 keeps counting for section 8's budgets; nothing changes. The budgets guard the opt-in measure suite on a shared development machine.
  - Ruling 55: the planner, shift supervisor, quality and viewer roles keep `readPlantMetrics`; a customer can remove it per role, and the removal sticks.
  - Ruling 56: the rows leave archived work centers out, in the default scope and among asked ids, as the plant's scope does (3.1).
  - Ruling 57: `last7Days` has a step for every stretch outside a work center's shift occurrences, marked `outsideShifts` and labelled with the plant date it starts on; the plant chart leaves out a step outside the shifts with nothing in any unit, and keeps every shift occurrence (3.2).
  - Ruling 58: a counter tag's first sample with no baseline opens from its own value, still flagged `missing_baseline`; a reset adds the peak before the drop only when the post-drop sample lies after `from` (4.1).
  - Ruling 59: a job order whose productivity cannot be calculated leaves the plant's productivity weights, and the plant answer names its work centers with `monitoring.productivity_not_calculable` (3.3).
  - Ruling 60: plant productivity and quality with no weight are `null`; the plant OEE is 0 when availability or productivity is 0, A × P × Q when all three are numbers, `null` otherwise (3.3).
  - Ruling 61: the chart's planned time (job time minus planned stops, unplanned stops kept in) differs from the OEE's (by reason classification) on purpose (3.2).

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
11. **Units** on the chart: one series per unit, each with its `planMinutes` (3.2).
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
15. **Buckets** are plant-local clock hours or days, or shift occurrences, clipped to the period's edges.
16. **Plant OEE** is composed in time, as 3.3 sets out.
17. **The chart's good output subtracts all scrap**, whatever its reason (3.2).
18. **`GET /oee` and the series** return unrounded ratios and the factor figures, always, with no flag (3.4).

Open, for the owner: none.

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
