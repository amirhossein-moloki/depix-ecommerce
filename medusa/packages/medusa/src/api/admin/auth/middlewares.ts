import {
  MiddlewareRoute,
  validateAndTransformBody,
} from "@medusajs/framework/http"
import { z } from "@medusajs/framework/zod"
import { adminLoginRateLimiter } from "../../utils/rate-limit"

export const AdminLoginBody = z
  .object({
    email: z.string().trim().min(1).max(255).optional(),
    username: z.string().trim().min(1).max(255).optional(),
    password: z.string().min(1).max(255),
  })
  .refine((data) => Boolean(data.email || data.username), {
    message: "Either email or username is required",
  })

export const adminAuthRoutesMiddlewares: MiddlewareRoute[] = [
  {
    method: ["POST"],
    matcher: "/admin/auth/login",
    middlewares: [
      adminLoginRateLimiter,
      validateAndTransformBody(AdminLoginBody),
    ],
  },
  {
    method: ["POST"],
    matcher: "/admin/auth/logout",
    middlewares: [],
  },
]
