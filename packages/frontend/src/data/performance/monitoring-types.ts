import type { paths } from '@mes/api-client'

export type WorkCenterEntry =
  paths['/monitoring/work-centers']['get']['responses'][200]['content']['application/json']['data'][number]
export type PlantAnswer =
  paths['/monitoring/plant']['get']['responses'][200]['content']['application/json']
export type ProductionAnswer =
  paths['/monitoring/production']['get']['responses'][200]['content']['application/json']
export type ProductionSeries = ProductionAnswer['data']['series'][number]
