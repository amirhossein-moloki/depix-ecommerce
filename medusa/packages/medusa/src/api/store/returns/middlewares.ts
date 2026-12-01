import {
  validateAndTransformBody,
  validateAndTransformQuery,
} from "@medusajs/framework"
import { authenticate, MiddlewareRoute } from "@medusajs/framework/http"
import { rejectBlockedCustomer } from "../../utils/reject-blocked-customer"
import * as QueryConfig from "./query-config"
import {
  ReturnsParams,
  StorePostReturnsReqSchema,
  StoreReturnShipmentSchema,
} from "./validators"

export const storeReturnsRoutesMiddlewares: MiddlewareRoute[] = [
  {
    method: ["GET"],
    matcher: "/store/returns",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformQuery(
        ReturnsParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/returns",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformBody(StorePostReturnsReqSchema),
      validateAndTransformQuery(
        ReturnsParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/returns/:id",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/returns/:id/shipment",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformBody(StoreReturnShipmentSchema),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/returns/:id/cancel",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
]
