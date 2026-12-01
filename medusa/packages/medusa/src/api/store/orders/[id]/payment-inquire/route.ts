import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { inquireOrderPaymentServerSide } from "../../../payments/gateway"

async function handleOrderPaymentInquire(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "احراز هویت برای استعلام پرداخت سفارش الزامی است."
    )
  }

  const orderId = req.params.id
  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const order = await orderService
    ?.retrieveOrder?.(orderId)
    .catch(() => null)

  if (!order || !order.customer_id || order.customer_id !== customerId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `سفارش با شناسه '${orderId}' یافت نشد.`
    )
  }

  const result = await inquireOrderPaymentServerSide(req.scope, order)
  return res.status(200).json(result)
}

export const GET = handleOrderPaymentInquire
export const POST = handleOrderPaymentInquire
