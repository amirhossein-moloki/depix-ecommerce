import {
  deleteLineItemsWorkflowId,
  updateLineItemInCartWorkflowId,
} from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { AdditionalData, HttpTypes } from "@medusajs/framework/types"
import { Modules } from "@medusajs/framework/utils"
import { assertCartOwnership, refetchCart } from "../../../helpers"
import { defaultStoreCartFields } from "../../../query-config"
import { recalculateCartShippingAndFreeShipping } from "../../../../shipping-options/free-shipping"

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreUpdateCartLineItem & AdditionalData,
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
  await we.run(updateLineItemInCartWorkflowId, {
    input: {
      cart_id: req.params.id,
      item_id: req.params.line_id,
      update: req.validatedBody,
      additional_data: req.validatedBody.additional_data,
    },
  })

  await recalculateCartShippingAndFreeShipping(req.scope, req.params.id)

  const fields =
    req.queryConfig?.fields && req.queryConfig.fields.length > 0
      ? req.queryConfig.fields
      : defaultStoreCartFields

  const updatedCart = await refetchCart(req.params.id, req.scope, fields)

  res.status(200).json({ cart: updatedCart })
}

export const PATCH = POST

export const DELETE = async (
  req: MedusaRequest<{}, HttpTypes.SelectParams>,
  res: MedusaResponse<HttpTypes.StoreLineItemDeleteResponse>
) => {
  await assertCartOwnership(
    req.scope,
    req.params.id,
    (req as AuthenticatedMedusaRequest).auth_context
  )

  const id = req.params.line_id

  const we = req.scope.resolve(Modules.WORKFLOW_ENGINE)
  await we.run(deleteLineItemsWorkflowId, {
    input: {
      cart_id: req.params.id,
      ids: [id],
    },
  })

  await recalculateCartShippingAndFreeShipping(req.scope, req.params.id)

  const cart = await refetchCart(
    req.params.id,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({
    id: id,
    object: "line-item",
    deleted: true,
    parent: cart,
  })
}
