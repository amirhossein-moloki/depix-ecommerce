import { updateCartPromotionsWorkflowId } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { MedusaError, Modules, PromotionActions } from "@medusajs/framework/utils"
import { assertCartOwnership, refetchCart } from "../../helpers"
import { recalculateCartShippingAndFreeShipping } from "../../../shipping-options/free-shipping"

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreCartAddPromotion & { code?: string },
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreCartResponse>
) => {
  await assertCartOwnership(
    req.scope,
    req.params.id,
    (req as AuthenticatedMedusaRequest).auth_context
  )

  const we = req.scope.resolve(Modules.WORKFLOW_ENGINE)
  const payload = req.validatedBody
  const promoCodes = payload.promo_codes ?? (payload.code ? [payload.code] : [])

  let wfResult: any
  try {
    wfResult = await we.run(updateCartPromotionsWorkflowId, {
      input: {
        promo_codes: promoCodes,
        cart_id: req.params.id,
        action:
          promoCodes.length > 0
            ? PromotionActions.ADD
            : PromotionActions.REPLACE,
        force_refresh_payment_collection: true,
      },
    })
  } catch (err: any) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      err?.message || "کد تخفیف نامعتبر یا منقضی شده است."
    )
  }

  const skippedPromoCodes: string[] = Array.isArray(
    wfResult?.result?.skipped_promo_codes
  )
    ? wfResult.result.skipped_promo_codes
    : []

  if (skippedPromoCodes.length > 0) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `کد تخفیف '${skippedPromoCodes.join(", ")}' قابل اعمال نیست (سقف استفاده یا بودجه کمپین تکمیل شده است).`
    )
  }

  await recalculateCartShippingAndFreeShipping(req.scope, req.params.id)

  const cart = await refetchCart(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  if (promoCodes.length > 0 && cart) {
    const appliedCodes = new Set<string>()
    for (const promo of (cart as any).promotions ?? []) {
      if (promo?.code) {
        appliedCodes.add(String(promo.code))
      }
    }
    for (const item of (cart as any).items ?? []) {
      for (const adj of item?.adjustments ?? []) {
        if (adj?.code) {
          appliedCodes.add(String(adj.code))
        }
      }
    }
    for (const method of (cart as any).shipping_methods ?? []) {
      for (const adj of method?.adjustments ?? []) {
        if (adj?.code) {
          appliedCodes.add(String(adj.code))
        }
      }
    }

    const hasInspectablePromotionData =
      Array.isArray((cart as any).promotions) ||
      (cart as any).items?.some((i: any) => Array.isArray(i?.adjustments)) ||
      (cart as any).shipping_methods?.some((m: any) =>
        Array.isArray(m?.adjustments)
      )

    if (hasInspectablePromotionData) {
      const unapplied = promoCodes.filter((c) => !appliedCodes.has(c))
      if (unapplied.length > 0) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `کد تخفیف '${unapplied.join(", ")}' شرایط اعمال روی این سبد خرید را ندارد.`
        )
      }
    }
  }

  res.status(200).json({ cart })
}

export const DELETE = async (
  req: MedusaRequest<
    HttpTypes.StoreCartRemovePromotion,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<{
    cart: HttpTypes.StoreCart
  }>
) => {
  await assertCartOwnership(
    req.scope,
    req.params.id,
    (req as AuthenticatedMedusaRequest).auth_context
  )

  const we = req.scope.resolve(Modules.WORKFLOW_ENGINE)
  const payload = req.validatedBody

  await we.run(updateCartPromotionsWorkflowId, {
    input: {
      promo_codes: payload.promo_codes,
      cart_id: req.params.id,
      action: PromotionActions.REMOVE,
      force_refresh_payment_collection: true,
    },
  })

  await recalculateCartShippingAndFreeShipping(req.scope, req.params.id)

  const cart = await refetchCart(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({ cart })
}
