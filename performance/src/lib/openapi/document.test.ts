import { describe, expect, it } from 'vitest'
import { openApiDocument } from './document.js'

type Schema = {
  properties?: Record<string, Schema>
  anyOf?: Schema[]
  type?: string | string[]
  items?: Schema
  required?: string[]
}
type Operation = {
  parameters?: Array<{ name: string; required?: boolean }>
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>
}
type Doc = { paths: Record<string, { get: Operation }> }

const dataOf = (path: string) =>
  (openApiDocument as Doc).paths[path]?.get.responses['200']?.content?.['application/json']?.schema
    .properties?.data

describe('performance service openapi document', () => {
  it('documents GET /oee with both range forms and GET /oee/series with its range', () => {
    const doc = openApiDocument as Doc
    expect(doc.paths['/oee']?.get.parameters?.map(p => p.name)).toEqual([
      'workCenterId',
      'range',
      'from',
      'to',
    ])
    expect(doc.paths['/oee/series']?.get.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'workCenterId', required: true }),
        expect.objectContaining({ name: 'range', required: true }),
      ]),
    )
  })

  it('types each factor figures and the range as nullable', () => {
    const oee = dataOf('/oee')
    for (const factor of ['availability', 'productivity', 'quality']) {
      expect(oee?.properties?.[factor]?.properties?.figures?.anyOf).toContainEqual({ type: 'null' })
    }
    expect(oee?.properties?.range?.anyOf).toContainEqual({ type: 'null' })
    expect(Object.keys(dataOf('/oee/series')?.properties ?? {})).toEqual([
      'workCenterId',
      'step',
      'total',
      'buckets',
    ])
  })

  it('documents GET /monitoring/work-centers with its two query parameters, each section optional and nullable', () => {
    const doc = openApiDocument as Doc
    const operation = doc.paths['/monitoring/work-centers']?.get
    expect(operation?.parameters?.map(p => [p.name, p.required ?? false])).toEqual([
      ['workCenterIds', false],
      ['include', false],
    ])
    const row = dataOf('/monitoring/work-centers')?.items
    const sections = [
      'state',
      'shift',
      'job',
      'production',
      'stops',
      'operators',
      'oee',
      'oeePrevious',
      'timeline',
      'signal',
    ]
    expect(row?.required).toEqual(['workCenterId', 'code', 'name', 'errors'])
    for (const section of sections) {
      expect(row?.properties?.[section]?.anyOf, section).toContainEqual({ type: 'null' })
    }
  })

  it('documents GET /monitoring/production with its required range, a nullable range, step and asOf, and the errors naming the work centers left out', () => {
    const doc = openApiDocument as Doc
    expect(
      doc.paths['/monitoring/production']?.get.parameters?.map(p => [p.name, p.required]),
    ).toEqual([['range', true]])
    const data = dataOf('/monitoring/production')
    expect(Object.keys(data?.properties ?? {})).toEqual([
      'range',
      'step',
      'series',
      'asOf',
      'errors',
    ])
    for (const field of ['range', 'step']) {
      expect(data?.properties?.[field]?.anyOf, field).toContainEqual({ type: 'null' })
    }
    expect(data?.properties?.asOf?.type).toEqual(['string', 'null'])
    expect(data?.properties?.errors?.type).toBe('array')
  })

  it('documents GET /monitoring/plant with its three nullable parts and their errors', () => {
    const data = dataOf('/monitoring/plant')
    expect(Object.keys(data?.properties ?? {})).toEqual(['oee', 'states', 'shifts', 'errors'])
    for (const part of ['oee', 'states', 'shifts']) {
      expect(data?.properties?.[part]?.anyOf, part).toContainEqual({ type: 'null' })
    }
  })
})
