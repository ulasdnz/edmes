export interface WebPrefs {
  sidebar: 'full' | 'rail'
  // The unit symbol the production chart draws, when the user picked one
  chartUnit?: string
}

const DEFAULTS: WebPrefs = { sidebar: 'full' }

const keyFor = (userId: string) => `edmes.web.prefs.${userId}`

// Each choice is read on its own: a broken one falls back without taking the others with it
export function readPrefs(storage: Pick<Storage, 'getItem'>, userId: string): WebPrefs {
  try {
    const stored: unknown = JSON.parse(storage.getItem(keyFor(userId)) ?? 'null')
    if (typeof stored !== 'object' || stored === null) return { ...DEFAULTS }
    const sidebar = 'sidebar' in stored ? stored.sidebar : undefined
    const chartUnit = 'chartUnit' in stored ? stored.chartUnit : undefined
    return {
      sidebar: sidebar === 'full' || sidebar === 'rail' ? sidebar : DEFAULTS.sidebar,
      ...(typeof chartUnit === 'string' ? { chartUnit } : {}),
    }
  } catch {
    return { ...DEFAULTS }
  }
}

// Changes the given choices and keeps the others
export function writePrefs(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  userId: string,
  change: Partial<WebPrefs>,
): void {
  try {
    storage.setItem(keyFor(userId), JSON.stringify({ ...readPrefs(storage, userId), ...change }))
  } catch {
    // the choice stays for this page only when the device keeps nothing
  }
}

// Device-local, kept before anyone signs in; a signed-in user's own language wins over it.
const LANGUAGE_KEY = 'edmes.web.language'

export function readLanguage(storage: Pick<Storage, 'getItem'>): string | null {
  try {
    return storage.getItem(LANGUAGE_KEY)
  } catch {
    return null
  }
}

export function writeLanguage(storage: Pick<Storage, 'setItem'>, language: string): void {
  try {
    storage.setItem(LANGUAGE_KEY, language)
  } catch {
    // the choice lasts for this page when the device keeps nothing
  }
}
