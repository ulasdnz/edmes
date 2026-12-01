/**
 * Internal-only user routes — mounted on /internal/v1 alone, never on the public API.
 */

import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody, validateParams } from '../../core/middleware/validate.js'
import * as userController from './user.controller.js'
import { findUserNames } from './user.service.js'
import {
  addUserWorkCenterSchema,
  type UserNamesBatchInput,
  userIdParamSchema,
  userNamesBatchSchema,
} from './user.validators.js'

const router = Router()

// work-center grants the creator access to a work center it just created
router.post(
  '/users/:id/work-center-ids',
  validateParams(userIdParamSchema),
  validateBody(addUserWorkCenterSchema),
  userController.addUserWorkCenter,
)

// performance turns the operator ids of the Overview into names
router.post(
  '/users/names:batch',
  validateBody(userNamesBatchSchema),
  async (req: Request<unknown, unknown, UserNamesBatchInput>, res: Response) => {
    res.json({ data: await findUserNames(req.body.ids) })
  },
)

export default router
