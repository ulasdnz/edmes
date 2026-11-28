import { oeePaths } from '../../modules/oee/oee.openapi.js'
import { generateOpenApiDocument } from './setup.js'

export const openApiDocument = generateOpenApiDocument(oeePaths)
