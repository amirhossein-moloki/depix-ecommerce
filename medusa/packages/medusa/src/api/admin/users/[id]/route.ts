import {
  removeUserAccountWorkflow,
  updateUsersWorkflow,
} from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes, UpdateUserDTO } from "@medusajs/framework/types"

import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import { refetchUser, syncAdminEmailPassCredentials } from "../helpers"
import { formatAdminUser } from "../rbac"
import { AdminUpdateUserType } from "../validators"

// Get user
export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.AdminUserParams>,
  res: MedusaResponse<HttpTypes.AdminUserResponse>
) => {
  const remoteQuery = req.scope.resolve(ContainerRegistrationKeys.REMOTE_QUERY)
  const { id } = req.params

  const query = remoteQueryObjectFromString({
    entryPoint: "user",
    variables: { id },
    fields: req.queryConfig.fields,
  })

  const [user] = await remoteQuery(query)
  if (!user) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `User with id: ${id} was not found`
    )
  }

  res.status(200).json({ user: formatAdminUser(user) })
}

// update user
export const POST = async (
  req: AuthenticatedMedusaRequest<
    AdminUpdateUserType,
    HttpTypes.AdminUserParams
  >,
  res: MedusaResponse<HttpTypes.AdminUserResponse>
) => {
  const existingUser = await refetchUser(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )
  if (!existingUser) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `User with id: ${req.params.id} was not found`
    )
  }

  const {
    name,
    username,
    phone,
    role,
    is_active,
    password,
    metadata: extraMetadata,
    ...directFields
  } = req.validatedBody

  const actorId = req.auth_context?.actor_id
  if (actorId && actorId === req.params.id && is_active === false) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "An admin user cannot deactivate their own account."
    )
  }

  // Protect the last active super_admin from deactivation or demotion
  const existingRole =
    (existingUser.metadata?.role as string | undefined) || "super_admin"
  const isTargetSuperAdmin = existingRole === "super_admin"
  const willLoseSuperAdmin =
    is_active === false || (role !== undefined && role !== "super_admin")

  if (isTargetSuperAdmin && willLoseSuperAdmin) {
    try {
      const userService = req.scope.resolve<any>(Modules.USER)
      if (typeof userService?.listUsers === "function") {
        const allUsers = await userService.listUsers({})
        const otherActiveSuperAdmins = (allUsers ?? []).filter((u: any) => {
          if (u.id === req.params.id) return false
          const r = (u.metadata?.role as string | undefined) || "super_admin"
          const active = u.metadata?.is_active !== false
          return r === "super_admin" && active
        })
        if (otherActiveSuperAdmins.length === 0) {
          throw new MedusaError(
            MedusaError.Types.NOT_ALLOWED,
            "Cannot deactivate or demote the last active super_admin account."
          )
        }
      }
    } catch (e) {
      if (e instanceof MedusaError) {
        throw e
      }
    }
  }

  // Prevent assigning a duplicate email belonging to another user
  if (
    directFields.email &&
    directFields.email.toLowerCase() !== String(existingUser.email || "").toLowerCase()
  ) {
    try {
      const userService = req.scope.resolve<any>(Modules.USER)
      if (typeof userService?.listUsers === "function") {
        const dupUsers = await userService.listUsers({
          email: directFields.email,
        })
        const conflict = (dupUsers ?? []).find(
          (u: any) => u.id !== req.params.id
        )
        if (conflict) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Email '${directFields.email}' is already in use by another admin user.`
          )
        }
      }
    } catch (e) {
      if (e instanceof MedusaError) {
        throw e
      }
    }
  }

  const mergedMetadata: Record<string, any> = {
    ...(existingUser.metadata ?? {}),
    ...(extraMetadata ?? {}),
  }
  if (name !== undefined) mergedMetadata.name = name
  if (username !== undefined) mergedMetadata.username = username
  if (phone !== undefined) mergedMetadata.phone = phone
  if (role !== undefined) mergedMetadata.role = role
  if (is_active !== undefined) mergedMetadata.is_active = is_active

  const workflow = updateUsersWorkflow(req.scope)

  const input = {
    updates: [
      {
        id: req.params.id,
        ...directFields,
        metadata: mergedMetadata,
      } as UpdateUserDTO,
    ],
  }

  await workflow.run({ input })

  await syncAdminEmailPassCredentials(req.scope, {
    previousEmail: existingUser.email,
    nextEmail: directFields.email ?? existingUser.email,
    password,
  })

  const user = await refetchUser(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({ user: formatAdminUser(user) })
}

export const PATCH = POST

// delete user
export const DELETE = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse<HttpTypes.AdminUserDeleteResponse>
) => {
  const { id } = req.params
  const { actor_id } = req.auth_context

  if (actor_id === id) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "A user cannot delete itself"
    )
  }

  try {
    const userService = req.scope.resolve<any>(Modules.USER)
    if (
      typeof userService?.retrieveUser === "function" &&
      typeof userService?.listUsers === "function"
    ) {
      const targetUser = await userService.retrieveUser(id).catch(() => null)
      const targetRole =
        (targetUser?.metadata?.role as string | undefined) || "super_admin"
      if (targetUser && targetRole === "super_admin") {
        const allUsers = await userService.listUsers({})
        const otherActiveSuperAdmins = (allUsers ?? []).filter((u: any) => {
          if (u.id === id) return false
          const r = (u.metadata?.role as string | undefined) || "super_admin"
          return r === "super_admin" && u.metadata?.is_active !== false
        })
        if (otherActiveSuperAdmins.length === 0) {
          throw new MedusaError(
            MedusaError.Types.NOT_ALLOWED,
            "Cannot delete the last active super_admin account."
          )
        }
      }
    }
  } catch (e) {
    if (e instanceof MedusaError) {
      throw e
    }
  }

  const workflow = removeUserAccountWorkflow(req.scope)

  await workflow.run({
    input: { userId: id },
  })

  res.status(200).json({
    id,
    object: "user",
    deleted: true,
  })
}
