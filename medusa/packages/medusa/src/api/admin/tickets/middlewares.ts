import { authenticate, MiddlewareRoute } from "@medusajs/framework/http"
import multer from "multer"

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
})

export const adminTicketRoutesMiddlewares: MiddlewareRoute[] = [
  {
    method: ["GET", "POST"],
    matcher: "/admin/ticket-categories",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["GET"],
    matcher: "/admin/tickets",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["GET"],
    matcher: "/admin/tickets/reports",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["GET"],
    matcher: "/admin/tickets/:id",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/messages",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/status",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/priority",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/assign",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/close",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/tickets/:id/reopen",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
  {
    method: ["POST"],
    matcher: "/admin/ticket-attachments",
    middlewares: [
      authenticate("user", ["session", "bearer", "api-key"]),
      upload.single("file") as any,
    ],
  },
  {
    method: ["GET"],
    matcher: "/admin/ticket-attachments/:id/download",
    middlewares: [authenticate("user", ["session", "bearer", "api-key"])],
  },
]
