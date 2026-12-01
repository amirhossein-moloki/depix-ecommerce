import { updateCustomersWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { MedusaError } from "@medusajs/framework/utils"
import { refetchCustomer } from "../../helpers"
import { defaultAdminCustomerFields } from "../../query-config"
import { AdminBlockCustomerType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<
    AdminBlockCustomerType,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse
) => {
  const existing = await refetchCustomer(
    req.params.id,
    req.scope,
    ["id", "metadata"]
  )
  if (!existing) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Customer with id "${req.params.id}" not found`
    )
  }

  const mergedMetadata = {
    ...(existing.metadata ?? {}),
    is_blocked: true,
    blocked_reason: req.validatedBody?.reason ?? null,
    blocked_at: new Date().toISOString(),
    blocked_by: req.auth_context?.actor_id ?? null,
  }

  await updateCustomersWorkflow(req.scope).run({
    input: {
      selector: { id: req.params.id },
      update: { metadata: mergedMetadata },
    },
  })

  const fields =
    req.queryConfig?.fields?.length > 0
      ? req.queryConfig.fields
      : defaultAdminCustomerFields
  const customer = await refetchCustomer(req.params.id, req.scope, fields)

  res.status(200).json({
    customer: {
      ...customer,
      is_blocked: customer?.metadata?.is_blocked === true,
    },
  })
}
