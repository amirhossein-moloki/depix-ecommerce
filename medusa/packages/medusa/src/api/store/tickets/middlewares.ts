import { authenticate, MiddlewareRoute } from "@medusajs/framework/http"
import multer from "multer"
import { rejectBlockedCustomer } from "../../utils/reject-blocked-customer"
import { supportAttachmentRateLimiter } from "../../utils/rate-limit"

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
})

export const storeTicketRoutesMiddlewares: MiddlewareRoute[] = [
  {
    method: ["GET"],
    matcher: "/store/ticket-categories",
    middlewares: [],
  },
  {
    method: ["POST"],
    matcher: "/store/support/attachments",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      supportAttachmentRateLimiter,
      upload.single("file") as any,
    ],
  },
  {
    method: ["POST"],
    matcher: "/store/ticket-attachments",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
      supportAttachmentRateLimiter,
      upload.single("file") as any,
    ],
  },
  {
    method: ["GET", "POST"],
    matcher: "/store/tickets",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/tickets/:id",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET", "POST"],
    matcher: "/store/tickets/:id/messages",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/orders/:id/ticket-products",
    middlewares: [
      authenticate("customer", ["session", "bearer"]),
      rejectBlockedCustomer,
    ],
  },
  {
    method: ["GET"],
    matcher: "/store/ticket-attachments/:id/download",
    middlewares: [
      authenticate(["customer", "user"], ["session", "bearer"]),
      rejectBlockedCustomer,
      supportAttachmentRateLimiter,
    ],
  },
]
