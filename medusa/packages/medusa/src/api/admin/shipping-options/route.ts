import { createShippingOptionsWorkflow } from "@medusajs/core-flows"
import { HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  extractBooleanRuleValue,
  formatAdminShippingOption,
  refetchShippingOption,
  resolveDefaultShippingOptionRefs,
} from "./helpers"

export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.AdminShippingOptionListParams>,
  res: MedusaResponse<HttpTypes.AdminShippingOptionListResponse>
) => {
  const remoteQuery = req.scope.resolve(ContainerRegistrationKeys.REMOTE_QUERY)
  const filters: Record<string, any> = { ...(req.filterableFields ?? {}) }
  const isReturnFilter = filters.is_return as boolean | undefined
  const adminOnlyFilter = filters.admin_only as boolean | undefined
  delete filters.is_return
  delete filters.admin_only

  const needsInMemoryRuleFilter =
    isReturnFilter !== undefined || adminOnlyFilter !== undefined

  if (!needsInMemoryRuleFilter) {
    const queryObject = remoteQueryObjectFromString({
      entryPoint: "shipping_options",
      variables: {
        filters,
        ...req.queryConfig.pagination,
      },
      fields: req.queryConfig.fields,
    })

    const { rows: shipping_options, metadata } = await remoteQuery(queryObject)

    return res.json({
      shipping_options: (shipping_options ?? []).map(formatAdminShippingOption),
      count: metadata.count,
      offset: metadata.skip,
      limit: metadata.take,
    })
  }

  const queryObject = remoteQueryObjectFromString({
    entryPoint: "shipping_options",
    variables: {
      filters,
      order: req.queryConfig.pagination?.order,
    },
    fields: req.queryConfig.fields,
  })

  const raw = await remoteQuery(queryObject)
  const allRows = Array.isArray(raw) ? raw : (raw?.rows ?? [])
  const filtered = allRows.filter((opt: any) => {
    if (isReturnFilter !== undefined) {
      const optIsReturn =
        extractBooleanRuleValue(opt?.rules, "is_return") === true
      if (optIsReturn !== Boolean(isReturnFilter)) {
        return false
      }
    }
    if (adminOnlyFilter !== undefined) {
      const enabledInStore = extractBooleanRuleValue(
        opt?.rules,
        "enabled_in_store"
      )
      const optAdminOnly = enabledInStore === false
      if (optAdminOnly !== Boolean(adminOnlyFilter)) {
        return false
      }
    }
    return true
  })

  const skip = req.queryConfig.pagination?.skip ?? 0
  const take = req.queryConfig.pagination?.take ?? 20
  const paged = filtered.slice(skip, skip + take).map(formatAdminShippingOption)

  return res.json({
    shipping_options: paged,
    count: filtered.length,
    offset: skip,
    limit: take,
  })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.AdminCreateShippingOption & Record<string, any>,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.AdminShippingOptionResponse>
) => {
  const shippingOptionPayload = await resolveDefaultShippingOptionRefs(
    req.scope,
    req.validatedBody as Record<string, any>
  )

  const workflow = createShippingOptionsWorkflow(req.scope)

  const { result } = await workflow.run({
    input: [shippingOptionPayload as any],
  })

  const shippingOption = await refetchShippingOption(
    result[0].id,
    req.scope,
    req.queryConfig.fields
  )

  res
    .status(200)
    .json({ shipping_option: formatAdminShippingOption(shippingOption) })
}
