import { createCustomersWorkflow } from "@medusajs/core-flows"

import { AdditionalData, HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { refetchCustomer } from "./helpers"
import { AdminCreateCustomerType } from "./validators"

export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.AdminCustomerFilters>,
  res: MedusaResponse<HttpTypes.AdminCustomerListResponse>
) => {
  const remoteQuery = req.scope.resolve(ContainerRegistrationKeys.REMOTE_QUERY)
  const filters: Record<string, any> = { ...(req.filterableFields ?? {}) }
  const isBlockedFilter = filters.is_blocked as boolean | undefined
  delete filters.is_blocked

  if (isBlockedFilter === undefined) {
    const query = remoteQueryObjectFromString({
      entryPoint: "customers",
      variables: {
        filters,
        ...req.queryConfig.pagination,
      },
      fields: req.queryConfig.fields,
    })

    const { rows: customers, metadata } = await remoteQuery(query)

    return res.json({
      customers,
      count: metadata.count,
      offset: metadata.skip,
      limit: metadata.take,
    })
  }

  const query = remoteQueryObjectFromString({
    entryPoint: "customers",
    variables: {
      filters,
      order: req.queryConfig.pagination?.order,
    },
    fields: req.queryConfig.fields,
  })

  const raw = await remoteQuery(query)
  const allRows = Array.isArray(raw) ? raw : (raw?.rows ?? [])
  const filtered = allRows.filter(
    (c: any) => Boolean(c?.metadata?.is_blocked) === Boolean(isBlockedFilter)
  )

  const skip = req.queryConfig.pagination?.skip ?? 0
  const take = req.queryConfig.pagination?.take ?? 50
  const paged = filtered.slice(skip, skip + take)

  return res.json({
    customers: paged,
    count: filtered.length,
    offset: skip,
    limit: take,
  })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<
    AdminCreateCustomerType & AdditionalData,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.AdminCustomerResponse>
) => {
  const { additional_data, ...rest } = req.validatedBody
  const createCustomers = createCustomersWorkflow(req.scope)

  const customersData = [
    {
      ...rest,
      created_by: req.auth_context.actor_id,
    },
  ]

  const { result } = await createCustomers.run({
    input: { customersData, additional_data },
  })

  const customer = await refetchCustomer(
    result[0].id,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({ customer })
}
