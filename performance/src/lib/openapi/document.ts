import { monitoringWorkCentersPaths } from '../../modules/monitoring/work-centers.openapi.js'
import { oeePaths } from '../../modules/oee/oee.openapi.js'
import { generateOpenApiDocument } from './setup.js'

export const openApiDocument = generateOpenApiDocument({
  ...oeePaths,
  ...monitoringWorkCentersPaths,
})
