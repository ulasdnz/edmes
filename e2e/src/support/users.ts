import { randomUUID } from 'node:crypto'
import { Api } from './api.js'

type Created = { _id: string }

// A role with exactly these permissions and a user who holds it and sees only these work centers,
// logged in.
export async function createRestrictedUser(
  adminApi: Api,
  permissions: string[],
  workCenterIds: string[],
): Promise<Api> {
  const suffix = randomUUID().slice(0, 8)
  const password = 'E2e-Restricted-2026'
  const role = await adminApi.post<Created>('user', '/api/v1/roles', {
    name: `Restricted ${suffix}`,
    permissions,
  })
  const email = `restricted-${suffix}@e2e.test`
  await adminApi.post('user', '/api/v1/users', {
    username: `restricted-${suffix}`,
    name: 'Restricted',
    surname: 'User',
    email,
    password,
    isActivated: true,
    roles: [role._id],
    workCenterIds,
  })
  const session = await new Api().post<{ token: string }>('user', '/api/v1/auth/login', {
    email,
    password,
  })
  return new Api({ authorization: `Bearer ${session.token}` })
}
