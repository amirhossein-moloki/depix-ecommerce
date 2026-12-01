import { addToCartWorkflowId } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { AdditionalData } from "@medusajs/types"
import { Modules } from "@medusajs/utils"
import { assertCartOwnership, refetchCart } from "../../helpers"
import { recalculateCartShippingAndFreeShipping } from "../../../shipping-options/free-shipping"

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreAddCartLineItem & AdditionalData,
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
  await we.run(addToCartWorkflowId, {
    input: {
      cart_id: req.params.id,
      items: [req.validatedBody],
      additional_data: req.validatedBody.additional_data,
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
