import { calculateShippingOptionsPricesWorkflow } from "@medusajs/core-flows"
import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getActiveFreeShippingStatus } from "../../free-shipping"

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreCalculateShippingOptionPrice,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreShippingOptionResponse>
) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  const { result } = await calculateShippingOptionsPricesWorkflow(
    req.scope
  ).run({
    input: {
      shipping_options: [{ id: req.params.id, data: req.validatedBody.data }],
      cart_id: req.validatedBody.cart_id,
    },
  })

  const fields = Array.from(
    new Set([
      ...(req.queryConfig?.fields ?? []),
      "rules.attribute",
      "rules.value",
    ])
  )

  const { data } = await query.graph({
    entity: "shipping_option",
    fields,
    filters: { id: req.params.id },
  })

  const shippingOption = data[0]
  const priceData = result[0]

  let resolvedPrice: typeof priceData & { original_amount?: number } = priceData
  const isReturnOption = Array.isArray(shippingOption?.rules)
    ? shippingOption.rules.some(
        (r: any) =>
          r?.attribute === "is_return" &&
          (r?.value === "true" || r?.values?.[0]?.value === "true")
      )
    : false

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
