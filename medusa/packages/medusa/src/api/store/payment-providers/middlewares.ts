import { authenticate, MiddlewareRoute } from "@medusajs/framework/http"
import { validateAndTransformQuery } from "@medusajs/framework"
import { rejectBlockedCustomer } from "../../utils/reject-blocked-customer"
import * as queryConfig from "./query-config"
import { StoreGetPaymentProvidersParams } from "./validators"

export const storePaymentProvidersMiddlewares: MiddlewareRoute[] = [
  {
    method: ["GET"],
    matcher: "/store/payment-providers",
    middlewares: [
      validateAndTransformQuery(
        StoreGetPaymentProvidersParams,
        queryConfig.listTransformPaymentProvidersQueryConfig
      ),
    ],
  },
  {
    method: ["GET", "POST"],
    matcher: "/store/payment-providers/callback",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
]
