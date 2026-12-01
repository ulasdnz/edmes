import { z } from 'zod'
import 'zod-openapi'
import { paginationSchema } from '@mes/core/pagination'
import { objectIdSchema } from '../../utils/validators.js'

const emailSchema = z.email({ message: 'validation.email_invalid' }).meta({
  example: 'john.doe@example.com',
  description: 'User email address',
})

const nameSchema = z
  .string({ message: 'validation.name_required' })
  .trim()
  .min(2, { message: 'validation.name_min' })
  .max(24, { message: 'validation.name_max' })
  .meta({ example: 'John', description: 'First name' })

const surnameSchema = z
  .string({ message: 'validation.surname_required' })
  .trim()
  .min(1, { message: 'validation.surname_required' })
  .meta({ example: 'Doe', description: 'Last name' })

const usernameSchema = z
  .string({ message: 'validation.username_required' })
  .trim()
  .toLowerCase()
  .min(3, { message: 'validation.username_min' })
  .max(30, { message: 'validation.username_max' })
  .regex(/^[a-z0-9._-]+$/, { message: 'validation.username_format' })
  .meta({ example: 'johndoe', description: 'Unique username' })

const passwordPolicySchema = z
  .string({ message: 'validation.password_required' })
  .min(8, { message: 'validation.password_policy_min' })
  .max(20, { message: 'validation.password_policy_max' })
  .meta({ example: 'SecureP@ss123', description: 'User account password' })

const passwordInputSchema = z
  .string({ message: 'validation.password_required' })
  .min(1, { message: 'validation.password_required' })

const objectIdArraySchema = z.array(objectIdSchema).default([])

const propsSchema = z.record(z.string(), z.string()).optional()

const birthDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'validation.birth_date_format' })
  .refine(
    v => {
      const d = new Date(`${v}T00:00:00Z`)
      return !Number.isNaN(d.getTime()) && v === d.toISOString().slice(0, 10)
    },
    { message: 'validation.birth_date_invalid' },
  )
  .meta({ example: '1990-05-15', description: 'Birth date (YYYY-MM-DD, date-only)' })

const genderSchema = z.enum(['male', 'female'])

export const registerSchema = z
  .object({
    username: usernameSchema,
    name: nameSchema,
    surname: surnameSchema,
    email: emailSchema,
    password: passwordPolicySchema,
  })
  .strict()

export const loginSchema = z
  .object({
    email: emailSchema,
    password: passwordInputSchema,
  })
  .strict()

export const updateMeSchema = z
  .object({
    name: nameSchema.optional(),
    surname: surnameSchema.optional(),
    email: emailSchema.optional(),
    gender: genderSchema.optional(),
    countryCode: z.string().optional(),
    birthDate: birthDateSchema.optional(),
    language: z.enum(['en', 'tr']).optional(),
    defaultDashboardId: objectIdSchema.nullable().optional(),
  })
  .strict()

// Only an administrator changes a username: PATCH /users/me refuses it
export const adminUpdateUserSchema = updateMeSchema
  .extend({
    username: usernameSchema.optional(),
    personalNumber: z.string().nullable().optional(),
    isActiveDirectoryUser: z.boolean().optional(),
    isActivated: z.boolean().optional(),
    departmentId: objectIdSchema.nullable().optional(),
    workCenterIds: objectIdArraySchema.optional(),
    specialities: objectIdArraySchema.optional(),
    roles: z.array(objectIdSchema).optional(),
    props: propsSchema,
  })
  .strict()

export const adminCreateUserSchema = registerSchema.extend(adminUpdateUserSchema.shape).strict()

export const adminResetPasswordSchema = z
  .object({
    password: passwordPolicySchema,
  })
  .strict()

export const userListSchema = paginationSchema.extend({
  isActivated: z
    .enum(['true', 'false'])
    .transform(v => v === 'true')
    .optional(),
  withoutWorkCenter: z
    .enum(['true', 'false'])
    .transform(v => v === 'true')
    .optional(),
  departmentId: objectIdSchema.optional(),
  roles: objectIdSchema.optional(),
  populate: z.string().optional(),
})

export const meQuerySchema = z.object({
  populate: z.enum(['roles']).optional(),
})

export const userIdParamSchema = z.object({
  id: objectIdSchema,
})

export const addUserWorkCenterSchema = z.object({ workCenterId: objectIdSchema }).strict()

export const userNamesBatchSchema = z
  .object({
    ids: z
      .array(objectIdSchema)
      .min(1)
      .max(500)
      .refine(ids => new Set(ids).size === ids.length, { message: 'error.duplicate_user_id' }),
  })
  .strict()

export type UserNamesBatchInput = z.infer<typeof userNamesBatchSchema>
export type RegisterInput = z.infer<typeof registerSchema>
export type LoginInput = z.infer<typeof loginSchema>
export type UpdateMeInput = z.infer<typeof updateMeSchema>
export type AdminCreateUserInput = z.infer<typeof adminCreateUserSchema>
export type AdminUpdateUserInput = z.infer<typeof adminUpdateUserSchema>
export type AdminResetPasswordInput = z.infer<typeof adminResetPasswordSchema>
export type UserListInput = z.infer<typeof userListSchema>
export type MeQueryInput = z.infer<typeof meQuerySchema>
