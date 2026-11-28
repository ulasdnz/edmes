import { cacheDel } from '../../lib/cache.js'

export const REASON_NAMES_KEY = 'reason:names'
export const REASON_NAMES_TTL_SECONDS = 300

// The monitoring reads cache every reason's name in one map; every reason write drops it
export const dropReasonNames = (): Promise<void> => cacheDel(REASON_NAMES_KEY)
