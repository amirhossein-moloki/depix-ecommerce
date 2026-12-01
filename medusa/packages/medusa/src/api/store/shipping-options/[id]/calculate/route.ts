import { calculateShippingOptionsPricesWorkflow } from "@medusajs/core-flows"
import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"
import { getActiveFreeShippingStatus } from "../../free-shipping"

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreCalculateShippingOptionPrice,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreShippingOptionResponse>
) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  const fields = Array.from(
    new Set([
      ...(req.queryConfig?.fields ?? []),
      "metadata",
      "rules.attribute",
      "rules.value",
    ])
  )

  const { data } = await query.graph({
    entity: "shipping_option",
    fields,
    filters: { id: req.params.id },
  })

  const shippingOption = data?.[0]
  if (!shippingOption) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Shipping Option with id: ${req.params.id} was not found`
    )
  }

  const hasRuleValue = (attribute: string, expected: string) =>
    Array.isArray(shippingOption.rules)
      ? shippingOption.rules.some(
          (r: any) =>
            r?.attribute === attribute &&
            (r?.value === expected || r?.values?.[0]?.value === expected)
        )
      : false

  const isReturnOption = hasRuleValue("is_return", "true")
  const isDisabledInStore = hasRuleValue("enabled_in_store", "false")

  if (
    shippingOption.metadata?.is_active === false ||
    isDisabledInStore ||
    isReturnOption
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Shipping option is disabled or not available for storefront checkout."
    )
  }

  const { result } = await calculateShippingOptionsPricesWorkflow(
    req.scope
  ).run({
    input: {
      shipping_options: [{ id: req.params.id, data: req.validatedBody.data }],
      cart_id: req.validatedBody.cart_id,
    },
  })

  const priceData = result[0]

  let resolvedPrice: typeof priceData & { original_amount?: number } = priceData

  if (
    !isReturnOption &&
    req.validatedBody?.cart_id &&
    Number(priceData?.calculated_amount ?? 0) > 0
  ) {
    try {
      const fs = await getActiveFreeShippingStatus(
        req.scope,
        req.validatedBody.cart_id
      )
      if (fs.status.is_eligible) {
        resolvedPrice = {
          ...priceData,
          original_amount: priceData.calculated_amount,
          calculated_amount: 0,
        }
        ;(shippingOption as any).original_amount = priceData.calculated_amount
        ;(shippingOption as any).is_free_shipping = true
      }
    } catch {
      // Preserve calculated gateway price if free-shipping check cannot resolve in test scopes
    }
  }

  shippingOption.calculated_price = resolvedPrice

  // ensure same shape as flat rate shipping options
  shippingOption.amount = resolvedPrice.calculated_amount
  shippingOption.is_tax_inclusive =
    resolvedPrice.is_calculated_price_tax_inclusive

  res.status(200).json({ shipping_option: shippingOption })
}
