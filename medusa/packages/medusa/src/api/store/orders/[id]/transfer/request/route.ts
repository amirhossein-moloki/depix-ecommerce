import {
  getOrderDetailWorkflow,
  requestOrderTransferWorkflow,
} from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import { MedusaError, Modules } from "@medusajs/framework/utils"

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.StoreRequestOrderTransfer,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreOrderResponse>
) => {
  const orderId = req.params.id
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to transfer order."
    )
  }

  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const order = await orderService
    ?.retrieveOrder?.(orderId)
    .catch(() => null)

  if (!order) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Order with id ${orderId} not found`
    )
  }

  if (order.customer_id && order.customer_id !== customerId) {
    throw new MedusaError(
      MedusaError.Types.FORBIDDEN,
      "You are not authorized to request transfer of this order."
    )
  }

  await requestOrderTransferWorkflow(req.scope).run({
    input: {
      order_id: orderId,
      customer_id: customerId,
      logged_in_user: customerId,
      description: req.validatedBody.description,
      update_order_email: req.validatedBody.update_order_email,
    },
  })

  const { result } = await getOrderDetailWorkflow(req.scope).run({
    input: {
      fields: req.queryConfig.fields,
      order_id: orderId,
    },
  })

  const isGuestOrder = !order.customer_id
  if (isGuestOrder) {
    // Do not expose full guest PII prior to transfer token confirmation
    return res.status(200).json({
      order: {
        id: result.id,
        transfer_requested: true,
      } as unknown as HttpTypes.StoreOrder,
    })
  }

  return res.status(200).json({ order: result as HttpTypes.StoreOrder })
}
