import { request, unreachable } from './telemetry-request.client.js'

export interface SummaryWindow {
  from: Date
  to: Date
}

export type ProducedQualityFlag = 'missing_baseline' | 'counter_reset_observed' | 'samples_missing'

export interface ProducedSummaryWindow {
  from: string
  to: string
  value: number
  qualityFlags: ProducedQualityFlag[]
}

export interface ProducedSummary {
  windows: ProducedSummaryWindow[]
  total: number
}

export interface SpeedSummaryWindow {
  from: string
  to: string
  durationMs: number
  timeWeightedAverage: number
  valueArea: number
  sampleCount: number
}

export interface SpeedSummary {
  windows: SpeedSummaryWindow[]
  total: {
    durationMs: number
    timeWeightedAverage: number
    valueArea: number
  }
}

/**
 * Fetch produced counts across multiple windows for a counter tag in one round trip.
 *
 * Caller is responsible for sending non-overlapping windows. Overlapping windows are
 * permitted but the `total` will double-count the intersecting regions.
 */
export async function producedSummary(
  tagId: string,
  windows: SummaryWindow[],
): Promise<ProducedSummary | null> {
  return request<ProducedSummary>(`/internal/v1/historian/${tagId}/produced-summary`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      windows: windows.map(w => ({ from: w.from.toISOString(), to: w.to.toISOString() })),
    }),
  })
}

/**
 * Fetch time-weighted speed summaries across multiple windows for a speed tag in one round trip.
 *
 * Caller is responsible for sending non-overlapping windows. Overlapping windows are
 * permitted but the `total.durationMs` / `total.valueArea` will double-count the
 * intersecting regions.
 */
export async function speedSummary(
  tagId: string,
  windows: SummaryWindow[],
): Promise<SpeedSummary | null> {
  return request<SpeedSummary>(`/internal/v1/historian/${tagId}/speed-summary`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      windows: windows.map(w => ({ from: w.from.toISOString(), to: w.to.toISOString() })),
    }),
  })
}

export interface SummaryRequest {
  tagId: string
  produced?: SummaryWindow[]
  speed?: SummaryWindow[]
  latest?: true
  device?: true
}

export interface SummaryItem {
  produced?: ProducedSummary
  speed?: SpeedSummary
  latest?: { value: number; occurredAt: string; unit: string | null } | null
  device?: { status: 'online' | 'offline' | 'unknown' } | null
  // The item asked for something its tag cannot give, such as `produced` of a non-counter tag; the
  // call itself succeeded and carries none of the result fields
  error?: { code: string }
}

// Telemetry answers at most this many items in one call
const SUMMARIES_BATCH_LIMIT = 200

/**
 * Summarize many tags: produced and speed windows, the last sample and the device status. Items
 * beyond 200 go in further calls sent in parallel; the answers merge into one record keyed by
 * `tagId`, `null` for a tag telemetry does not know. One failed call fails the whole one.
 */
export async function summariesBatch(
  items: SummaryRequest[],
): Promise<Record<string, SummaryItem | null>> {
  const chunks: SummaryRequest[][] = []
  for (let i = 0; i < items.length; i += SUMMARIES_BATCH_LIMIT) {
    chunks.push(items.slice(i, i + SUMMARIES_BATCH_LIMIT))
  }

  const answers = await Promise.all(
    chunks.map(async chunk => {
      const answer = await request<Record<string, SummaryItem | null>>(
        '/internal/v1/historian/summaries:batch',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            items: chunk.map(item => ({
              ...item,
              produced: item.produced?.map(toWire),
              speed: item.speed?.map(toWire),
            })),
          }),
        },
      )
      // `request` answers null for a 404. The route always answers 200 with one entry per tag, so a
      // 404 means telemetry has no such route: a failure, not an empty answer
      if (answer === null) throw unreachable('HTTP 404')
      return answer
    }),
  )

  const merged: Record<string, SummaryItem | null> = {}
  for (const answer of answers) Object.assign(merged, answer)
  return merged
}

const toWire = (w: SummaryWindow) => ({ from: w.from.toISOString(), to: w.to.toISOString() })
