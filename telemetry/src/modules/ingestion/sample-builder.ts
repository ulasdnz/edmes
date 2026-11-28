import type { HistorianSample } from './historian.repository.js'
import type { PredecessorEntry } from './predecessor-cache.js'

export function buildSample(
  behavior: string,
  value: number,
  occurredAt: Date,
  pred: PredecessorEntry | undefined,
): HistorianSample {
  const prevValue = pred?.value ?? null
  const prevTs = pred?.occurredAt ?? null

  if (behavior === 'counter') {
    const prev2Value = pred?.prevValue ?? null
    const prev2Ts = pred?.prevTs ?? null

    let reset = false
    if (prev2Value != null && prevValue != null) {
      reset =
        (prev2Value > value && value > prevValue) || (prev2Value > prevValue && prevValue > value)
    }

    return { occurredAt, value, prevValue, prevTs, prev2Value, prev2Ts, reset }
  }

  return { occurredAt, value, prevValue, prevTs }
}

// What the ingestion remembers of a tag after it stored this sample
export function nextPredecessor(
  behavior: string,
  value: number,
  occurredAt: Date,
  pred: PredecessorEntry | undefined,
): PredecessorEntry {
  return {
    value,
    occurredAt,
    prevValue: pred?.value ?? null,
    prevTs: pred?.occurredAt ?? null,
    ...(behavior === 'counter'
      ? {
          prev2Value: pred?.prevValue ?? null,
          prev2Ts: pred?.prevTs ?? null,
        }
      : {}),
  }
}
