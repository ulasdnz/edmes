import { PRIVILEGES } from '@mes/privileges'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { config } from '../../../config/index.js'
import { SYSTEM_ADMIN_ROLE_NAME, SYSTEM_ADMIN_USERNAME } from '../../../constants/system-admin.js'
import Role from '../../../modules/role/role.model.js'
import User from '../../../modules/user/user.model.js'
import { ensureDefaultRoles } from '../default-roles.js'
import { initLoaders } from '../index.js'

vi.mock('../mongoose.js', () => ({
  initMongoose: vi.fn(),
}))

vi.mock('../express.js', () => ({
  initExpress: vi.fn().mockResolvedValue({}),
}))

vi.mock('../../../database/migrations/index.js', () => ({
  runMigrations: vi.fn(),
}))

vi.mock('../../../jobs/subscribers.js', () => ({
  initSubscribers: vi.fn(),
  shutdownSubscribers: vi.fn(),
}))

vi.mock('../../../jobs/events.js', () => ({
  emitUserCreated: vi.fn(),
  emitUserUpdated: vi.fn(),
  emitUserDeleted: vi.fn(),
  emitRoleCreated: vi.fn(),
  emitRoleUpdated: vi.fn(),
  emitRoleDeleted: vi.fn(),
}))

vi.mock('../../../lib/redis.js', () => ({
  initRedis: vi.fn(),
  closeRedis: vi.fn(),
  redisClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    quit: vi.fn(),
  },
  sharedClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    quit: vi.fn(),
  },
  streamClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    xadd: vi.fn().mockResolvedValue('1-0'),
    xreadgroup: vi.fn().mockResolvedValue(null),
    xgroup: vi.fn(),
    xack: vi.fn(),
    quit: vi.fn(),
  },
}))

vi.mock('../../../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  morganMiddleware: vi.fn(),
  httpLoggerMiddleware: vi.fn(),
}))

const systemUsername = SYSTEM_ADMIN_USERNAME
const systemRoleName = SYSTEM_ADMIN_ROLE_NAME

describe('system admin bootstrap', () => {
  it('creates a full-access system admin role and user on startup', async () => {
    await initLoaders()

    const role = await Role.findOne({ name: systemRoleName }).lean()
    const user = await User.findOne({ username: systemUsername }).lean()

    expect(role).toBeTruthy()
    expect(role?.permissions).toHaveLength(PRIVILEGES.length)
    expect(role?.permissions).toEqual(expect.arrayContaining(PRIVILEGES.map(p => p.code)))

    expect(user).toBeTruthy()
    expect(user?.username).toBe(systemUsername)
    expect(user?.isActivated).toBe(true)
    expect(user?.roles.map(String)).toContain(String(role?._id))
  })

  // The plant figures of the Overview need readPlantMetrics, which no other code implies
  it('gives the system admin role readPlantMetrics on startup and again after it was taken away', async () => {
    await initLoaders()
    expect((await Role.findOne({ name: systemRoleName }).lean())?.permissions).toContain(
      'readPlantMetrics',
    )

    await Role.updateOne({ name: systemRoleName }, { $pull: { permissions: 'readPlantMetrics' } })
    await initLoaders()

    expect((await Role.findOne({ name: systemRoleName }).lean())?.permissions).toContain(
      'readPlantMetrics',
    )
  })

  it('is idempotent — no duplicates on repeated startup', async () => {
    await initLoaders()
    await initLoaders()

    expect(await Role.countDocuments({ name: systemRoleName })).toBe(1)
    expect(await User.countDocuments({ username: systemUsername })).toBe(1)
  })

  it('syncs role permissions and description on repeated startup', async () => {
    await initLoaders()

    const role = await Role.findOne({ name: systemRoleName })

    await Role.findOneAndUpdate(
      { _id: role!._id },
      {
        $set: {
          permissions: ['readUsers'],
          description: 'stale',
        },
      },
    )

    await initLoaders()

    const syncedRole = await Role.findOne({ name: systemRoleName }).lean()

    expect(syncedRole?.permissions).toHaveLength(PRIVILEGES.length)
    expect(syncedRole?.permissions).toEqual(expect.arrayContaining(PRIVILEGES.map(p => p.code)))
    expect(syncedRole?.description).toBe('Bootstrapped full-access system administrator role')
  })

  it('preserves user changes to name, email and surname across restarts', async () => {
    await initLoaders()

    const user = await User.findOne({ username: systemUsername })

    await User.findOneAndUpdate(
      { _id: user!._id },
      {
        $set: {
          name: 'Ahmet',
          surname: 'Yilmaz',
          email: 'ahmet@factory.local',
        },
      },
    )

    await initLoaders()

    const syncedUser = await User.findOne({ username: systemUsername }).lean()

    expect(syncedUser?.name).toBe('Ahmet')
    expect(syncedUser?.surname).toBe('Yilmaz')
    expect(syncedUser?.email).toBe('ahmet@factory.local')
  })

  it('re-adds system admin role if removed from user', async () => {
    await initLoaders()

    const role = await Role.findOne({ name: systemRoleName }).lean()
    const user = await User.findOne({ username: systemUsername })

    await User.findOneAndUpdate({ _id: user!._id }, { $set: { roles: [] } })

    await initLoaders()

    const syncedUser = await User.findOne({ username: systemUsername }).lean()
    expect(syncedUser?.roles.map(String)).toContain(String(role?._id))
  })

  it('reactivates user if deactivated', async () => {
    await initLoaders()

    const user = await User.findOne({ username: systemUsername })

    await User.findOneAndUpdate({ _id: user!._id }, { $set: { isActivated: false } })

    await initLoaders()

    const syncedUser = await User.findOne({ username: systemUsername }).lean()
    expect(syncedUser?.isActivated).toBe(true)
  })

  it('does not reset password on repeated startup', async () => {
    await initLoaders()

    const userBefore = await User.findOne({ username: systemUsername }).select('+password').lean()
    const passwordBefore = userBefore!.password

    await initLoaders()

    const userAfter = await User.findOne({ username: systemUsername }).select('+password').lean()
    expect(userAfter!.password).toBe(passwordBefore)
  })

  it('creates the ready-made roles on the first startup and not again once deleted', async () => {
    await initLoaders()
    expect(await Role.countDocuments({ key: { $exists: true } })).toBe(5)

    await Role.deleteOne({ key: 'quality' })
    await initLoaders()
    expect(await Role.exists({ key: 'quality' })).toBeNull()
  })

  it('finishes the ready-made roles when the first startup was interrupted before the admin role', async () => {
    await ensureDefaultRoles({ firstInstall: true })
    await Role.deleteMany({ key: { $in: ['quality', 'operator', 'viewer'] } })
    expect(await Role.exists({ name: systemRoleName })).toBeNull()

    await initLoaders()

    expect(await Role.countDocuments({ key: { $exists: true } })).toBe(5)
    expect(await Role.exists({ name: systemRoleName })).toBeTruthy()
  })

  describe('password change at the first sign-in', () => {
    const { SYSTEM_ADMIN_PASSWORD, SYSTEM_ADMIN_MUST_CHANGE_PASSWORD } = config
    const mustChange = async () =>
      (await User.findOne({ username: systemUsername }).lean())?.mustChangePassword

    afterEach(() => {
      config.SYSTEM_ADMIN_PASSWORD = SYSTEM_ADMIN_PASSWORD
      config.SYSTEM_ADMIN_MUST_CHANGE_PASSWORD = SYSTEM_ADMIN_MUST_CHANGE_PASSWORD
    })

    it('is required for the default password', async () => {
      config.SYSTEM_ADMIN_PASSWORD = undefined
      config.SYSTEM_ADMIN_MUST_CHANGE_PASSWORD = false

      await initLoaders()

      expect(await mustChange()).toBe(true)
    })

    it('is required for a password install.sh generated', async () => {
      config.SYSTEM_ADMIN_PASSWORD = 'generated-pass1'
      config.SYSTEM_ADMIN_MUST_CHANGE_PASSWORD = true

      await initLoaders()

      expect(await mustChange()).toBe(true)
    })

    it('is not required for a password someone chose', async () => {
      config.SYSTEM_ADMIN_PASSWORD = 'chosen-pass1'
      config.SYSTEM_ADMIN_MUST_CHANGE_PASSWORD = false

      await initLoaders()

      expect(await mustChange()).toBe(false)
    })
  })

  describe('ready-made roles and the loader order', () => {
    const { SYSTEM_ADMIN_BOOTSTRAP_ENABLED } = config

    afterEach(() => {
      config.SYSTEM_ADMIN_BOOTSTRAP_ENABLED = SYSTEM_ADMIN_BOOTSTRAP_ENABLED
    })

    // scenario: DefaultRoles.loaderOrder / happy path / empty database
    it('creates the five ready-made roles and the system admin role on an empty database', async () => {
      config.SYSTEM_ADMIN_BOOTSTRAP_ENABLED = true

      await initLoaders()

      const keys = (await Role.find({ key: { $exists: true } }).lean()).map(r => r.key).sort()
      expect(keys).toEqual(['operator', 'planner', 'quality', 'shiftSupervisor', 'viewer'])
      expect(await Role.exists({ name: systemRoleName })).toBeTruthy()
    })

    // scenario: DefaultRoles.loaderOrder / constraints / system admin role exists, no ready-made role
    it('creates no ready-made role when the system admin role already exists', async () => {
      config.SYSTEM_ADMIN_BOOTSTRAP_ENABLED = true
      await Role.create({ name: systemRoleName, permissions: ['readUsers'] })

      await initLoaders()

      expect(await Role.countDocuments({ key: { $exists: true } })).toBe(0)
    })

    // scenario: DefaultRoles.loaderOrder / constraints / bootstrap disabled
    it('creates neither ready-made roles nor the system admin role when bootstrap is disabled', async () => {
      config.SYSTEM_ADMIN_BOOTSTRAP_ENABLED = false

      await initLoaders()

      expect(await Role.countDocuments({ key: { $exists: true } })).toBe(0)
      expect(await Role.exists({ name: systemRoleName })).toBeNull()
    })
  })
})
