import type { TFunction } from 'i18next'

const pad = (value: number) => String(value).padStart(2, '0')

// "14 min 07 s" under an hour, "1 h 12 min" from an hour, never negative
export function formatDuration(seconds: number, t: TFunction): string {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  if (hours > 0) return t('monitoring.duration.hoursMinutes', { hours, minutes: pad(minutes) })
  if (minutes > 0) {
    return t('monitoring.duration.minutesSeconds', { minutes, seconds: pad(rest) })
  }
  return t('monitoring.duration.seconds', { seconds: rest })
}

export function formatPercent(ratio: number, language: string): string {
  // a ratio that rounds to zero has no sign
  const shown = Math.abs(ratio) < 0.0005 ? 0 : ratio
  return new Intl.NumberFormat(language, {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(shown)
}

export function formatQuantity(value: number, language: string): string {
  return new Intl.NumberFormat(language).format(value)
}

// The magnitude with one decimal; the UI draws the direction as an arrow from the sign
export function formatPoints(points: number, language: string): string {
  return new Intl.NumberFormat(language, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(Math.abs(points))
}
