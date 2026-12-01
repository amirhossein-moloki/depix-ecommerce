import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { inquireGatewayPayment } from "../../gateway"
import { getPaymentPlatform } from "../../platform"

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const paymentId = req.params.id
  const authContext = (req as AuthenticatedMedusaRequest).auth_context
  const customerId = authContext?.actor_id

  if (authContext !== undefined || customerId) {
    if (!customerId) {
      throw new MedusaError(
        MedusaError.Types.UNAUTHORIZED,
        "Authentication required"
      )
    }
    const platform = await getPaymentPlatform(req.scope)
    const payment = await platform.paymentRepo.findById(paymentId)
    if (!payment) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Payment '${paymentId}' not found`
      )
    }

    let ownerId = payment.metadata?.customer_id as string | undefined
    if (!ownerId && payment.metadata?.order_id) {
      try {
        const orderService = req.scope.resolve<any>(Modules.ORDER)
        const order = await orderService.retrieveOrder(
          String(payment.metadata.order_id)
        )
        ownerId = order?.customer_id
      } catch {
        ownerId = undefined
      }
    }
    if (!ownerId && payment.metadata?.cart_id) {
      try {
        const cartService = req.scope.resolve<any>(Modules.CART)
        const cart = await cartService.retrieveCart(
          String(payment.metadata.cart_id)
        )
        ownerId = cart?.customer_id
      } catch {
        ownerId = undefined
      }
    }

    if (!ownerId || ownerId !== customerId) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Payment '${paymentId}' not found`
      )
    }
  }

  const result = await inquireGatewayPayment(req.scope, paymentId)
  return res.status(200).json(result)
}
