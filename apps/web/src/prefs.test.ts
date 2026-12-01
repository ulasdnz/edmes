import { describe, expect, it } from 'vitest'
import { readPrefs, writePrefs } from './prefs'

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const items = new Map<string, string>()
  return {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  }
}

describe('prefs', () => {
  // scenario: writePrefs(storage, 'u1', { sidebar: 'rail' }) then readPrefs → same, stored under edmes.web.prefs.u1
  it('stores a written choice under the key of the user and reads it back', () => {
    const storage = memoryStorage()
    writePrefs(storage, 'u1', { sidebar: 'rail' })
    expect(readPrefs(storage, 'u1')).toEqual({ sidebar: 'rail' })
    expect(storage.getItem('edmes.web.prefs.u1')).toBe('{"sidebar":"rail"}')
  })

  it('keeps one record per user', () => {
    const storage = memoryStorage()
    writePrefs(storage, 'u1', { sidebar: 'rail' })
    expect(readPrefs(storage, 'u1')).toEqual({ sidebar: 'rail' })
    expect(readPrefs(storage, 'u2')).toEqual({ sidebar: 'full' })
  })

  it('falls back to the default for a broken record', () => {
    const storage = memoryStorage()
    storage.setItem('edmes.web.prefs.u3', '{not json')
    expect(readPrefs(storage, 'u3')).toEqual({ sidebar: 'full' })
    storage.setItem('edmes.web.prefs.u4', '{"sidebar":"wide"}')
    expect(readPrefs(storage, 'u4')).toEqual({ sidebar: 'full' })
  })

  it('keeps the chart unit beside the sidebar, each write changing only its own choice', () => {
    const storage = memoryStorage()
    writePrefs(storage, 'u1', { chartUnit: 'm' })
    writePrefs(storage, 'u1', { sidebar: 'rail' })
    expect(readPrefs(storage, 'u1')).toEqual({ sidebar: 'rail', chartUnit: 'm' })
    writePrefs(storage, 'u1', { chartUnit: 'pcs' })
    expect(readPrefs(storage, 'u1')).toEqual({ sidebar: 'rail', chartUnit: 'pcs' })
    expect(readPrefs(storage, 'u2')).toEqual({ sidebar: 'full' })
  })

  it('reads each choice on its own from a record with a broken one', () => {
    const storage = memoryStorage()
    storage.setItem('edmes.web.prefs.u5', '{"sidebar":"rail","chartUnit":5}')
    expect(readPrefs(storage, 'u5')).toEqual({ sidebar: 'rail' })
    expect(readPrefs(storage, 'u5')).not.toHaveProperty('chartUnit')
    storage.setItem('edmes.web.prefs.u6', '{"sidebar":"wide","chartUnit":"m"}')
    expect(readPrefs(storage, 'u6')).toEqual({ sidebar: 'full', chartUnit: 'm' })
  })

  it('works when storage is unavailable', () => {
    const blocked = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(readPrefs(blocked, 'u1')).toEqual({ sidebar: 'full' })
    expect(() => writePrefs(blocked, 'u1', { sidebar: 'rail' })).not.toThrow()
  })
})
