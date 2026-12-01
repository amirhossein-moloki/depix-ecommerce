import {
  deleteShippingOptionsWorkflow,
  updateShippingOptionsWorkflow,
} from "@medusajs/core-flows"
import { FulfillmentWorkflow, HttpTypes } from "@medusajs/framework/types"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  formatAdminShippingOption,
  normalizeAdminShippingAmountToIrr,
  refetchShippingOption,
  upsertBooleanShippingOptionRules,
} from "../helpers"
import { defaultAdminShippingOptionFields } from "../query-config"
import { MedusaError } from "@medusajs/framework/utils"

export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.AdminGetShippingOptionParams>,
  res: MedusaResponse<HttpTypes.AdminShippingOptionResponse>
) => {
  const shippingOption = await refetchShippingOption(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  if (!shippingOption) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Shipping Option with id: ${req.params.id} not found`
    )
  }

  res.json({ shipping_option: formatAdminShippingOption(shippingOption) })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.AdminUpdateShippingOption & Record<string, any>,
    HttpTypes.AdminGetShippingOptionParams
  >,
  res: MedusaResponse<HttpTypes.AdminShippingOptionResponse>
) => {
  const existing = await refetchShippingOption(
    req.params.id,
    req.scope,
    defaultAdminShippingOptionFields
  )
  if (!existing) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Shipping Option with id: ${req.params.id} not found`
    )
  }

  const rawBody = { ...(req.validatedBody as Record<string, any>) }
  const priceUnit: "irr" | "irt" =
    rawBody.price_unit === "irt" ? "irt" : "irr"

  const {
    amount_irr,
    price_unit: _ignoredUnit,
    estimated_days,
    description,
    is_active,
    is_return,
    ...rest
  } = rawBody

  const cleanUpdate: Record<string, any> = { ...rest }

  if (
    rest.metadata !== undefined ||
    estimated_days !== undefined ||
    description !== undefined ||
    is_active !== undefined
  ) {
    const mergedMeta: Record<string, any> = {
      ...(existing.metadata ?? {}),
      ...(rest.metadata ?? {}),
    }
    if (estimated_days !== undefined) mergedMeta.estimated_days = estimated_days
    if (description !== undefined) mergedMeta.description = description
    if (is_active !== undefined) mergedMeta.is_active = is_active
    cleanUpdate.metadata = mergedMeta
  }

  if (Array.isArray(rest.prices)) {
    cleanUpdate.prices = rest.prices.map((p: any) => {
      const rawCurrency =
        typeof p?.currency_code === "string"
          ? p.currency_code.trim().toLowerCase()
          : undefined
      const isIrtCurrency = rawCurrency === "irt"
      const normalizedCurrency = isIrtCurrency ? "irr" : rawCurrency
      const effectiveUnit: "irr" | "irt" = isIrtCurrency ? "irt" : priceUnit
      return {
        ...p,
        ...(normalizedCurrency !== undefined
          ? { currency_code: normalizedCurrency }
          : {}),
        ...(p?.amount !== undefined
          ? { amount: normalizeAdminShippingAmountToIrr(p.amount, effectiveUnit) }
          : {}),
      }
    })
  } else if (amount_irr !== undefined) {
    const normalizedAmount = normalizeAdminShippingAmountToIrr(
      amount_irr,
      priceUnit
    )
    const existingPrices = Array.isArray(existing.prices)
      ? existing.prices
      : []
    const existingIrr = existingPrices.find(
      (p: any) => String(p?.currency_code || "").toLowerCase() === "irr"
    )
    cleanUpdate.prices = existingIrr?.id
      ? [
          {
            id: existingIrr.id,
            currency_code: "irr",
            amount: normalizedAmount,
          },
        ]
      : [
          {
            currency_code: "irr",
            amount: normalizedAmount,
          },
        ]
  }

  const nextRules = upsertBooleanShippingOptionRules(
    existing.rules,
    rest.rules,
    { is_return, is_active }
  )
  if (nextRules !== undefined) {
    cleanUpdate.rules = nextRules
  }

  const workflow = updateShippingOptionsWorkflow(req.scope)

  const workflowInput: FulfillmentWorkflow.UpdateShippingOptionsWorkflowInput =
    {
      id: req.params.id,
      ...(cleanUpdate as any),
    }

  const { result } = await workflow.run({
    input: [workflowInput],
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

export const PUT = POST
export const PATCH = POST

export const DELETE = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse<HttpTypes.AdminShippingOptionDeleteResponse>
) => {
  const shippingOptionId = req.params.id
  const existing = await refetchShippingOption(
    shippingOptionId,
    req.scope,
    ["id"]
  )
  if (!existing) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Shipping Option with id: ${shippingOptionId} not found`
    )
  }

  const workflow = deleteShippingOptionsWorkflow(req.scope)

  await workflow.run({
    input: { ids: [shippingOptionId] },
  })

  res
    .status(200)
    .json({ id: shippingOptionId, object: "shipping_option", deleted: true })
}
