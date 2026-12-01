import { type PaginatedResult, paginate } from '@mes/core/pagination'
import jwt from 'jsonwebtoken'
import { config } from '../../config/index.js'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { SYSTEM_ADMIN_ROLE_NAME } from '../../constants/system-admin.js'
import CustomError from '../../core/errors/index.js'
import { isSystemAdminByUsername } from '../../core/loaders/system-admin.js'
import { saveImage } from '../../core/middleware/upload.js'
import { invalidateAuthCache } from '../../jobs/auth-cache.events.js'
import { emitUserCreated, emitUserDeleted, emitUserUpdated } from '../../jobs/events.js'
import { logger } from '../../lib/logger.js'
import { hashPassword, verifyPassword } from '../../lib/password.js'
import Role from '../role/role.model.js'
import User, { type IUser } from './user.model.js'
import type { AuthResponse, UserResponse } from './user.types.js'
import type {
  AdminCreateUserInput,
  AdminResetPasswordInput,
  AdminUpdateUserInput,
  LoginInput,
  RegisterInput,
  UserListInput,
} from './user.validators.js'

// ─── Auth ────────────────────────────────────────────────────────────────────

export const registerUser = async (data: RegisterInput): Promise<UserResponse> => {
  const existing = await User.findOne({ email: data.email })
  if (existing) {
    throw new CustomError(409, 'user.email_in_use')
  }

  const hashedPassword = await hashPassword(data.password)

  const user = await User.create({
    ...data,
    password: hashedPassword,
  })
  const { password: _password, ...response } = user.toObject()

  await emitUserCreated(user._id.toString())

  return response
}

export const loginUser = async (data: LoginInput): Promise<AuthResponse> => {
  const user = await User.findOne({ email: data.email }).select(
    '+password +failedLoginAttempts +lastFailedLoginAt',
  )
  if (!user) {
    throw new CustomError(401, 'auth.invalid_credentials')
  }

  // ── Login blocking check ─────────────────────────────────────────────────
  const { LOGIN_MAX_ATTEMPTS, LOGIN_BLOCKING_DURATION_MS } = config

  if (
    user.failedLoginAttempts >= LOGIN_MAX_ATTEMPTS &&
    user.lastFailedLoginAt &&
    Date.now() - new Date(user.lastFailedLoginAt).getTime() < LOGIN_BLOCKING_DURATION_MS
  ) {
    const remainingSec = Math.ceil(
      (LOGIN_BLOCKING_DURATION_MS - (Date.now() - new Date(user.lastFailedLoginAt).getTime())) /
        1000,
    )
    throw new CustomError(429, 'auth.account_temporarily_locked', {
      remainingSeconds: remainingSec,
    })
  }

  // ── Password comparison ──────────────────────────────────────────────────
  const isValid = await verifyPassword(data.password, user.password)

  if (!isValid) {
    await recordFailedLogin(
      user._id.toString(),
      user.failedLoginAttempts,
      user.lastFailedLoginAt ?? null,
    )
    throw new CustomError(401, 'auth.invalid_credentials')
  }

  // ── Successful login — reset counter ─────────────────────────────────────
  await resetFailedLogin(user._id.toString(), user.failedLoginAttempts)

  const token = jwt.sign(
    {
      id: user._id.toString(),
    },
    config.JWT_SECRET,
    { expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] },
  )

  const {
    password: _password,
    failedLoginAttempts: _failedLoginAttempts,
    lastFailedLoginAt: _lastFailedLoginAt,
    ...userResponse
  } = user.toObject()

  return {
    user: userResponse,
    token,
  }
}

// ─── Login blocking helpers ──────────────────────────────────────────────────

/**
 * Increment the failed login counter. If the blocking window has expired,
 * reset the counter to 1 (new window).
 */
const recordFailedLogin = async (
  userId: string,
  currentAttempts: number,
  lastFailedAt: Date | null,
): Promise<void> => {
  const { LOGIN_MAX_ATTEMPTS, LOGIN_BLOCKING_DURATION_MS } = config

  const windowExpired =
    currentAttempts >= LOGIN_MAX_ATTEMPTS &&
    lastFailedAt &&
    Date.now() - new Date(lastFailedAt).getTime() >= LOGIN_BLOCKING_DURATION_MS

  const newCount = windowExpired ? 1 : currentAttempts + 1

  await User.findByIdAndUpdate(userId, {
    $set: {
      failedLoginAttempts: newCount,
      lastFailedLoginAt: new Date(),
    },
  })

  logger.warn(`Failed login attempt ${newCount} for user ${userId}`, {
    event: 'user.login.failed',
    userId,
    attemptCount: newCount,
  })
}

/**
 * Reset the failed login counter on successful login.
 * Skips DB write if already clean (counter is 0).
 */
const resetFailedLogin = async (userId: string, currentAttempts: number): Promise<void> => {
  if (currentAttempts === 0) return

  await User.findByIdAndUpdate(userId, {
    $set: {
      failedLoginAttempts: 0,
      lastFailedLoginAt: null,
    },
  })
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

export const deleteUser = async (userId: string): Promise<void> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  if (isSystemAdminByUsername(user.username)) {
    throw new CustomError(403, 'user.system_admin_protected')
  }

  await User.deleteOne({ _id: user._id })
  await invalidateAuthCache(userId)
  await emitUserDeleted(userId)
}

export const updateUser = async (userId: string, data: Partial<IUser>): Promise<UserResponse> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  if (isSystemAdminByUsername(user.username) && data.username !== undefined) {
    throw new CustomError(403, 'user.system_admin_username_protected')
  }

  if (data.email && data.email !== user.email) {
    const existing = await User.findOne({ email: data.email })
    if (existing) {
      throw new CustomError(409, 'user.email_in_use')
    }
  }

  Object.assign(user, data)
  await user.save()

  const needsInvalidation =
    data.roles !== undefined || data.isActivated !== undefined || data.workCenterIds !== undefined
  if (needsInvalidation) {
    await invalidateAuthCache(userId)
  }

  await emitUserUpdated(userId)

  return user
}

export const updateAvatar = async (
  userId: string,
  file: Express.Multer.File,
): Promise<UserResponse> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  // Before the old avatar goes: an upload that is not an image must leave the current one in place
  const photoUrl = await saveImage(file)

  const previous = user.photoUrl
  user.photoUrl = photoUrl
  await user.save()
  // Only once the user points at the new file: a failed save must not leave a missing one behind
  await deleteAvatarFile(previous)

  // Other tabs and devices refresh the session on it and stop showing the old file
  await emitUserUpdated(userId)

  return user
}

// Removing nothing is not an error: the call is safe to repeat
export const removeAvatar = async (userId: string): Promise<UserResponse> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  if (user.photoUrl) {
    const previous = user.photoUrl
    user.photoUrl = null
    await user.save()
    await deleteAvatarFile(previous)
    await emitUserUpdated(userId)
  }

  return user
}

const deleteAvatarFile = async (photoUrl: string | null | undefined): Promise<void> => {
  if (!photoUrl || photoUrl.includes('node.js_logo')) return
  const filePath = photoUrl.replace('/uploads/', 'uploads/')
  try {
    const fs = await import('fs/promises')
    await fs.unlink(filePath)
  } catch {
    logger.warn(`Failed to delete avatar file: ${filePath}`, {
      event: 'user.avatar.delete_failed',
      filePath,
    })
  }
}

export const getUser = async (
  userId: string,
  options: { populateRoles?: boolean } = {},
): Promise<UserResponse> => {
  if (userId === SYSTEM_IDENTITY) {
    return {
      _id: SYSTEM_IDENTITY as any,
      username: 'system',
      email: 'system@internal',
      name: 'System',
      surname: 'Process',
      roles: [],
      isActivated: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any
  }

  const query = User.findById(userId)
  // Name and description only: the caller needs no readRoles to know its own roles
  if (options.populateRoles) query.populate({ path: 'roles', select: 'name description' })
  const user = await query
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  return user
}

export const getUsers = async (input: UserListInput): Promise<PaginatedResult<IUser>> => {
  const { isActivated, withoutWorkCenter, departmentId, roles, populate, ...pagination } = input

  const filters: Record<string, unknown> = {}
  if (isActivated !== undefined) filters.isActivated = isActivated
  if (withoutWorkCenter) filters['workCenterIds.0'] = { $exists: false }
  if (departmentId) filters.departmentId = departmentId
  if (roles) filters.roles = roles

  const populateFields = populate?.split(',').map(s => s.trim()) ?? []
  const populateOptions = populateFields.includes('roles')
    ? [{ path: 'roles', select: 'name description' }]
    : []

  return paginate(User, filters, pagination, {
    select: '-password -failedLoginAttempts -lastFailedLoginAt',
    populate: populateOptions,
    searchFields: ['name', 'surname', 'username', 'email'],
    allowedSortFields: [
      'name',
      'surname',
      'username',
      'email',
      'createdAt',
      'updatedAt',
      'isActivated',
    ],
  })
}

export const findById = async (userId: string): Promise<UserResponse> => {
  if (userId === SYSTEM_IDENTITY) {
    return getUser(userId)
  }

  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  return user
}

export const findByUsername = async (username: string): Promise<UserResponse> => {
  const user = await User.findOne({ username })
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }
  return user
}

export const findByEmail = async (email: string): Promise<UserResponse> => {
  const user = await User.findOne({ email })
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }
  return user
}

export const findByIdWithRoles = async (userId: string): Promise<UserResponse> => {
  const user = await User.findById(userId).populate({
    path: 'roles',
    select: 'name description',
  })
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }
  return user
}

export const getUserRolesAndPermissions = async (
  userId: string,
): Promise<{ roles: string[]; permissions: string[] }> => {
  if (userId === SYSTEM_IDENTITY) {
    return { roles: [], permissions: ['*'] }
  }

  const user = await User.findById(userId).populate('roles', 'permissions').lean()

  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  const roleDocs = (user.roles as any[]) || []
  const roleIds = roleDocs.map((r: any) => String(r._id))
  const permissions = [...new Set(roleDocs.flatMap((r: any) => r.permissions || []))] as string[]

  return { roles: roleIds, permissions }
}

export const getUserAuthStatus = async (
  userId: string,
): Promise<{ isActivated: boolean; passwordChangedAt: string | null }> => {
  if (userId === SYSTEM_IDENTITY) {
    return { isActivated: true, passwordChangedAt: null }
  }

  const user = await User.findById(userId).select('+passwordChangedAt -_id isActivated').lean()

  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  return {
    isActivated: user.isActivated,
    passwordChangedAt: user.passwordChangedAt ? user.passwordChangedAt.toISOString() : null,
  }
}

export const getUserAuthContext = async (
  userId: string,
): Promise<{
  isActivated: boolean
  passwordChangedAt: string | null
  roles: string[]
  permissions: string[]
  workCenterIds: string[]
}> => {
  if (userId === SYSTEM_IDENTITY) {
    return {
      isActivated: true,
      passwordChangedAt: null,
      roles: [],
      permissions: ['*'],
      workCenterIds: [],
    }
  }

  const user = await User.findById(userId)
    .populate('roles', 'permissions')
    .select('+passwordChangedAt isActivated workCenterIds roles')
    .lean()

  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  const roleDocs = (user.roles as any[]) || []
  const roleIds = roleDocs.map((r: any) => String(r._id))
  const permissions = [...new Set(roleDocs.flatMap((r: any) => r.permissions || []))] as string[]

  return {
    isActivated: user.isActivated,
    passwordChangedAt: user.passwordChangedAt ? user.passwordChangedAt.toISOString() : null,
    roles: roleIds,
    permissions,
    workCenterIds: (user.workCenterIds ?? []).map(String),
  }
}

export const getUserWorkCenterIds = async (userId: string): Promise<string[]> => {
  if (userId === SYSTEM_IDENTITY) return []

  const user = await User.findById(userId).select('workCenterIds').lean()
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  return (user.workCenterIds ?? []).map(String)
}

// Atomic, so concurrent grants for the same user (e.g. work centers created at the same time)
// cannot overwrite each other the way a read-modify-write of the whole array does.
export const addUserWorkCenter = async (
  userId: string,
  workCenterId: string,
): Promise<string[]> => {
  const user = await User.findOneAndUpdate(
    { _id: userId },
    { $addToSet: { workCenterIds: workCenterId } },
    { returnDocument: 'after' },
  )
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  await invalidateAuthCache(userId)
  await emitUserUpdated(userId)

  return (user.workCenterIds ?? []).map(String)
}

export const findUserNames = async (
  ids: string[],
): Promise<Record<string, { name: string; surname: string } | null>> => {
  const users = await User.find({ _id: { $in: ids } })
    .select('name surname')
    .lean()
  const byId = new Map(users.map(u => [String(u._id), { name: u.name, surname: u.surname }]))
  return Object.fromEntries(ids.map(id => [id, byId.get(id) ?? null]))
}

export const getLanguages = (): string[] => {
  return ['tr', 'en']
}

export const getPropsKeys = async (): Promise<string[]> => {
  const result = await User.aggregate([
    { $project: { propKeys: { $objectToArray: '$props' } } },
    { $unwind: '$propKeys' },
    { $group: { _id: null, keys: { $addToSet: '$propKeys.k' } } },
  ])

  return result[0]?.keys || []
}

// ─── Internal Dependency Checks ────────────────────────────────────────────────

export const checkUserDependencies = async (
  fieldName: 'departmentId' | 'workCenterIds',
  fieldValue: string,
): Promise<boolean> => {
  const count = await User.countDocuments({ [fieldName]: fieldValue })
  return count > 0
}

export const adminCreateUser = async (data: AdminCreateUserInput): Promise<UserResponse> => {
  const existing = await User.findOne({ email: data.email })
  if (existing) {
    throw new CustomError(409, 'user.email_in_use')
  }

  const hashedPassword = await hashPassword(data.password)

  const user = await User.create({
    ...data,
    password: hashedPassword,
  })
  const { password: _password, ...response } = user.toObject()

  await emitUserCreated(user._id.toString())

  return response
}

export const adminUpdateUser = async (
  userId: string,
  data: AdminUpdateUserInput,
): Promise<UserResponse> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  if (isSystemAdminByUsername(user.username)) {
    if (data.username !== undefined) {
      throw new CustomError(403, 'user.system_admin_username_protected')
    }
    if (data.isActivated === false) {
      throw new CustomError(403, 'user.system_admin_deactivation_protected')
    }
    if (data.roles !== undefined) {
      const systemRole = await Role.findOne({ name: SYSTEM_ADMIN_ROLE_NAME }).lean()
      if (systemRole && !data.roles.includes(systemRole._id.toString())) {
        throw new CustomError(403, 'user.system_admin_role_protected')
      }
    }
  }

  if (data.email && data.email !== user.email) {
    const existing = await User.findOne({ email: data.email })
    if (existing) {
      throw new CustomError(409, 'user.email_in_use')
    }
  }

  Object.assign(user, data)
  await user.save()

  const needsInvalidation =
    data.roles !== undefined || data.isActivated !== undefined || data.workCenterIds !== undefined
  if (needsInvalidation) {
    await invalidateAuthCache(userId)
  }

  await emitUserUpdated(userId)

  return user
}

export const adminResetPassword = async (
  userId: string,
  data: AdminResetPasswordInput,
): Promise<void> => {
  const user = await User.findById(userId)
  if (!user) {
    throw new CustomError(404, 'user.not_found')
  }

  const hashedPassword = await hashPassword(data.password)

  user.password = hashedPassword
  user.passwordChangedAt = new Date()
  user.mustChangePassword = false

  // Also reset any active blocking since password is manually reset by admin
  user.failedLoginAttempts = 0
  user.lastFailedLoginAt = null

  await user.save()

  await invalidateAuthCache(userId)
}
