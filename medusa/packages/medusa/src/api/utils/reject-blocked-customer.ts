import {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"

/**
 * Rejects requests from customer accounts explicitly blocked by an administrator
 * (`customer.metadata.is_blocked === true`) with 403 Forbidden.
 */
export async function rejectBlockedCustomer(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) {
  const authContext = (req as any).auth_context
  if (!authContext?.actor_id || authContext.actor_type !== "customer") {
    return next()
  }

  try {
    const customerService = req.scope?.resolve<any>(Modules.CUSTOMER)
    if (typeof customerService?.retrieveCustomer !== "function") {
      return next()
    }

    const customer = await customerService
      .retrieveCustomer(authContext.actor_id)
      .catch(() => null)
    if (customer?.metadata?.is_blocked === true) {
      return res.status(403).json({
        type: "forbidden",
        code: "account_blocked",
        message: "حساب کاربری شما مسدود شده است.",
      })
    }
  } catch {
    // Allow minimal test scopes without Customer module registered
  }

  return next()
}
