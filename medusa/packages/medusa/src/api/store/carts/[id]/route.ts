import { updateCartWorkflowId } from "@medusajs/core-flows"
import { AdditionalData, HttpTypes } from "@medusajs/framework/types"

import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import {
  assertCartObjectOwnership,
  attachAuthenticatedCustomerToCart,
  reconcileStaleCartPromotions,
  refetchCart,
  sanitizeClientCartMetadata,
} from "../helpers"
import { recalculateCartShippingAndFreeShipping } from "../../shipping-options/free-shipping"

export const GET = async (
  req: MedusaRequest<HttpTypes.StoreGetCartsCart>,
  res: MedusaResponse<HttpTypes.StoreCartResponse>
) => {
  let cart = await refetchCart(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  assertCartObjectOwnership(
    cart,
    (req as AuthenticatedMedusaRequest).auth_context
  )

  const reconciled = await reconcileStaleCartPromotions(req.scope, cart).catch(
    () => false
  )
  if (reconciled) {
    cart = await refetchCart(
      req.params.id,
      req.scope,
      req.queryConfig.fields
    )
  }

  res.json({ cart })
}

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreUpdateCart & AdditionalData & { phone?: string | null },
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<{
    cart: HttpTypes.StoreCart
  }>
) => {
  const authContext = (req as AuthenticatedMedusaRequest).auth_context
  const actorId = authContext?.actor_id
  const we = req.scope.resolve(Modules.WORKFLOW_ENGINE)
  const cartService = (() => {
    try {
      return req.scope.resolve<any>(Modules.CART)
    } catch {
      return null
    }
  })()
  const existingCart = await cartService
    ?.retrieveCart?.(req.params.id)
    .catch(() => null)

  if (existingCart) {
    assertCartObjectOwnership(existingCart, authContext)
  }

  if (actorId && !existingCart?.customer_id) {
    await attachAuthenticatedCustomerToCart(req.scope, req.params.id, actorId)
  }

  const { phone, metadata, ...rest } = req.validatedBody as any
  const inputBody: Record<string, any> = { ...rest }

  if (metadata !== undefined) {
    inputBody.metadata = sanitizeClientCartMetadata(
      metadata,
      existingCart?.metadata ?? null
    )
  }

  if (phone !== undefined) {
    inputBody.metadata = {
      ...(inputBody.metadata ?? existingCart?.metadata ?? {}),
      phone,
    }
    if (inputBody.shipping_address && !inputBody.shipping_address.phone) {
      inputBody.shipping_address = {
        ...inputBody.shipping_address,
        phone,
      }
    }
  }

  await we.run(updateCartWorkflowId, {
    input: {
      ...inputBody,
      id: req.params.id,
      additional_data: req.validatedBody.additional_data,
    },
  })

  if (
    rest.shipping_address !== undefined ||
    (rest as any).promo_codes !== undefined ||
    rest.region_id !== undefined
  ) {
    await recalculateCartShippingAndFreeShipping(req.scope, req.params.id).catch(
      () => false
    )
  }

  const cart = await refetchCart(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({ cart })
}

export const PATCH = POST
