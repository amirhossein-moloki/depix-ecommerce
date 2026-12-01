import { validateAndTransformQuery } from "@medusajs/framework"
import {
  MiddlewareRoute,
  validateAndTransformBody,
} from "@medusajs/framework/http"
import { authenticate } from "../../../utils/middlewares/authenticate-middleware"
import { rejectBlockedCustomer } from "../../utils/reject-blocked-customer"
import * as QueryConfig from "./query-config"
import {
  StoreAcceptOrderTransfer,
  StoreCancelOrder,
  StoreGetOrderParams,
  StoreGetOrdersParams,
  StoreRequestOrderTransfer,
  StoreDeclineOrderTransferRequest,
} from "./validators"

export const storeOrderRoutesMiddlewares: MiddlewareRoute[] = [
  {
    method: ["GET"],
    matcher: "/store/orders",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformQuery(
        StoreGetOrdersParams,
        QueryConfig.listTransformQueryConfig
      ),
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/orders/:id/invoice",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/orders/:id/invoice/pdf",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET", "POST"],
    matcher: "/store/orders/:id/payment-inquire",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/orders/:id",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/orders/:id/cancel",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformBody(StoreCancelOrder),
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/orders/:id/transfer/request",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformBody(StoreRequestOrderTransfer),
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/orders/:id/transfer/cancel",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/orders/:id/transfer/accept",
    middlewares: [
      validateAndTransformBody(StoreAcceptOrderTransfer),
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/orders/:id/transfer/decline",
    middlewares: [
      validateAndTransformBody(StoreDeclineOrderTransferRequest),
      validateAndTransformQuery(
        StoreGetOrderParams,
        QueryConfig.retrieveTransformQueryConfig
      ),
    ],
  },
]
