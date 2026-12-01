import { createI18n } from '@mes/frontend/i18n'
import { describe, expect, it } from 'vitest'
import { en } from '../../locales/en'
import { tr } from '../../locales/tr'
import { formatDuration, formatPercent, formatPoints, formatQuantity } from './format'

const t = (language: 'en' | 'tr') => createI18n({ language, resources: { en, tr } }).t

describe('formatDuration', () => {
  // scenario: Format.monitoring / happy path / durations in English and Turkish
  it('writes minutes and seconds under an hour, hours and minutes from an hour', () => {
    expect(formatDuration(847, t('en'))).toBe('14 min 07 s')
    expect(formatDuration(4320, t('en'))).toBe('1 h 12 min')
    expect(formatDuration(847, t('tr'))).toBe('14 dk 07 sn')
    expect(formatDuration(4320, t('tr'))).toBe('1 sa 12 dk')
  })

  // scenario: Format.monitoring / boundaries / the hour, the second before it, a negative value
  it('rolls over at the hour and floors a negative value at zero', () => {
    expect(formatDuration(3599, t('en'))).toBe('59 min 59 s')
    expect(formatDuration(3600, t('en'))).toBe('1 h 00 min')
    expect(formatDuration(-5, t('en'))).toBe('0 s')
    expect(formatDuration(0, t('en'))).toBe('0 s')
    expect(formatDuration(45.9, t('en'))).toBe('45 s')
    expect(formatDuration(60, t('en'))).toBe('1 min 00 s')
  })
})

describe('formatPercent', () => {
  // scenario: Format.monitoring / happy path / percentages by language
  it('shows one decimal in the language of the page', () => {
    expect(formatPercent(0.714, 'en')).toBe('71.4%')
    expect(formatPercent(0.714, 'tr')).toBe('%71,4')
    expect(formatPercent(1, 'en')).toBe('100.0%')
  })

  it('never prints a negative zero', () => {
    expect(formatPercent(-0.0004, 'en')).toBe('0.0%')
    expect(formatPercent(-0.0004, 'tr')).toBe('%0,0')
    expect(formatPercent(-0, 'en')).toBe('0.0%')
  })
})

describe('formatQuantity', () => {
  it('groups digits by language', () => {
    expect(formatQuantity(12345, 'en')).toBe('12,345')
    expect(formatQuantity(12345, 'tr')).toBe('12.345')
  })
})

describe('formatPoints', () => {
  it('shows one decimal', () => {
    expect(formatPoints(1.6, 'en')).toBe('1.6')
    expect(formatPoints(2, 'en')).toBe('2.0')
    expect(formatPoints(1.6, 'tr')).toBe('1,6')
  })

  it('formats the magnitude: the sign is the arrow of the UI', () => {
    expect(formatPoints(-1.6, 'en')).toBe('1.6')
    expect(formatPoints(-1.6, 'tr')).toBe('1,6')
  })

  it('never prints a negative zero', () => {
    expect(formatPoints(-0, 'en')).toBe('0.0')
    expect(formatPoints(-0.04, 'en')).toBe('0.0')
    expect(formatPoints(-0.04, 'tr')).toBe('0,0')
  })
})
