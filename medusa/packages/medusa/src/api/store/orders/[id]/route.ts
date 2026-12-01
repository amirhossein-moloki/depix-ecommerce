import { getOrderDetailWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { MedusaError } from "@medusajs/framework/utils"
import { applyOrderStatusMetadata } from "../../../utils/order-status"

/**
 * Retrieves order details strictly scoped to the authenticated customer (`order.customer_id === actor_id`).
 */
export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.StoreGetOrderParams>,
  res: MedusaResponse<HttpTypes.StoreOrderResponse>
) => {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to view order."
    )
  }

  const fields = Array.from(
    new Set([...(req.queryConfig?.fields ?? []), "customer_id"])
  )

  const workflow = getOrderDetailWorkflow(req.scope)
  const { result } = await workflow.run({
    input: {
      fields,
      order_id: req.params.id,
      filters: {
        is_draft_order: false,
        customer_id: customerId,
      },
    },
  })

  if (!result || result.customer_id !== customerId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Order with id ${req.params.id} not found`
    )
  }

  res
    .status(200)
    .json({ order: applyOrderStatusMetadata(result) as HttpTypes.StoreOrder })
}
