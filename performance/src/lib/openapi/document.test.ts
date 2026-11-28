import { describe, expect, it } from 'vitest'
import { openApiDocument } from './document.js'

type Schema = { properties?: Record<string, Schema>; anyOf?: Schema[]; type?: string }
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
})
