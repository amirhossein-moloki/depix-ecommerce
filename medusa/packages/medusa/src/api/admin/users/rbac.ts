import {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"

export const ADMIN_ROLES = [
  "super_admin",
  "admin",
  "orders",
  "inventory",
  "support",
  "blog",
] as const

export type AdminRole = (typeof ADMIN_ROLES)[number]

export const ROLE_PERMISSIONS: Record<AdminRole, string[]> = {
  super_admin: ["*"],
  admin: [
    "products:*",
    "collections:*",
    "orders:*",
    "draft-orders:*",
    "claims:*",
    "exchanges:*",
    "invoices:*",
    "returns:*",
    "return-reasons:*",
    "shipping:*",
    "shipping-options:*",
    "shipping-profiles:*",
    "fulfillment-sets:*",
    "stock-locations:*",
    "fulfillments:*",
    "inventory:*",
    "customers:*",
    "promotions:*",
    "campaigns:*",
    "free-shipping-rules:*",
    "categories:*",
    "brands:*",
    "tickets:*",
    "ticket-categories:*",
    "reviews:*",
    "reports:*",
    "media:*",
    "size-guides:*",
    "banners:*",
    "price-alerts:*",
    "stock-alerts:*",
    "users:read",
  ],
  orders: [
    "orders:*",
    "draft-orders:*",
    "returns:*",
    "return-reasons:read",
    "claims:*",
    "exchanges:*",
    "invoices:*",
    "fulfillments:*",
    "customers:read",
  ],
  inventory: [
    "products:*",
    "inventory:*",
    "stock-locations:*",
    "shipping-options:*",
    "shipping-profiles:*",
    "categories:*",
    "brands:*",
    "media:*",
    "size-guides:*",
    "collections:*",
    "price-alerts:*",
    "stock-alerts:*",
  ],
  support: [
    "tickets:*",
    "ticket-categories:*",
    "reviews:*",
    "orders:read",
    "customers:read",
  ],
  blog: ["blog:*", "media:*"],
}

export const getPermissionsForRole = (
  role?: string,
  customPermissions?: unknown
): string[] => {
  if (Array.isArray(customPermissions) && customPermissions.length > 0) {
    return customPermissions.map(String)
  }

  const normalizedRole = role ? String(role).trim() : "unassigned"
  if (!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, normalizedRole)) {
    // Fail closed for unrecognized role names
    return []
  }
  return ROLE_PERMISSIONS[normalizedRole as AdminRole]
}

export const formatAdminUser = (user: any) => {
  if (!user) {
    return user
  }

  const metadata = user.metadata ?? {}
  const fullName = [user.first_name, user.last_name]
    .filter(Boolean)
    .join(" ")
    .trim()
  const role = (metadata.role as string) || "unassigned"
  const permissions = getPermissionsForRole(role, metadata.permissions)

  return {
    ...user,
    name: (metadata.name as string) || fullName || user.email || "",
    username: (metadata.username as string) || user.email || "",
    phone: (metadata.phone as string) ?? null,
    role,
    permissions,
    is_active: metadata.is_active !== false,
  }
}

const ROUTE_RESOURCE_MAP: Array<[RegExp, string]> = [
  [/^\/admin\/users(\/|$)/, "users"],
  [/^\/admin\/invites(\/|$)/, "users"],
  [/^\/admin\/rbac(\/|$)/, "users"],
  [/^\/admin\/orders(\/|$)/, "orders"],
  [/^\/admin\/order-changes(\/|$)/, "orders"],
  [/^\/admin\/order-edits(\/|$)/, "orders"],
  [/^\/admin\/payment-collections(\/|$)/, "orders"],
  [/^\/admin\/payments(\/|$)/, "orders"],
  [/^\/admin\/draft-orders(\/|$)/, "draft-orders"],
  [/^\/admin\/returns(\/|$)/, "returns"],
  [/^\/admin\/return-reasons(\/|$)/, "return-reasons"],
  [/^\/admin\/refund-reasons(\/|$)/, "return-reasons"],
  [/^\/admin\/claims(\/|$)/, "claims"],
  [/^\/admin\/exchanges(\/|$)/, "exchanges"],
  [/^\/admin\/invoices(\/|$)/, "invoices"],
  [/^\/admin\/fulfillments(\/|$)/, "fulfillments"],
  [/^\/admin\/fulfillment-sets(\/|$)/, "fulfillment-sets"],
  [/^\/admin\/fulfillment-providers(\/|$)/, "fulfillments"],
  [/^\/admin\/shipping-options(\/|$)/, "shipping-options"],
  [/^\/admin\/shipping-option-types(\/|$)/, "shipping-options"],
  [/^\/admin\/shipping-profiles(\/|$)/, "shipping-profiles"],
  [/^\/admin\/product-categories(\/|$)/, "categories"],
  [/^\/admin\/products(\/|$)/, "products"],
  [/^\/admin\/product-/, "products"],
  [/^\/admin\/property-labels(\/|$)/, "products"],
  [/^\/admin\/recommendations(\/|$)/, "products"],
  [/^\/admin\/layouts(\/|$)/, "products"],
  [/^\/admin\/inventory(\/|$)/, "inventory"],
  [/^\/admin\/inventory-items(\/|$)/, "inventory"],
  [/^\/admin\/reservations(\/|$)/, "inventory"],
  [/^\/admin\/stock-locations(\/|$)/, "stock-locations"],
  [/^\/admin\/categories(\/|$)/, "categories"],
  [/^\/admin\/brands(\/|$)/, "brands"],
  [/^\/admin\/media(\/|$)/, "media"],
  [/^\/admin\/uploads(\/|$)/, "media"],
  [/^\/admin\/size-guides(\/|$)/, "size-guides"],
  [/^\/admin\/banners(\/|$)/, "banners"],
  [/^\/admin\/blog(\/|$)/, "blog"],
  [/^\/admin\/collections(\/|$)/, "collections"],
  [/^\/admin\/price-alerts(\/|$)/, "price-alerts"],
  [/^\/admin\/stock-alerts(\/|$)/, "stock-alerts"],
  [/^\/admin\/promotions(\/|$)/, "promotions"],
  [/^\/admin\/campaigns(\/|$)/, "campaigns"],
  [/^\/admin\/free-shipping-rules(\/|$)/, "free-shipping-rules"],
  [/^\/admin\/tickets(\/|$)/, "tickets"],
  [/^\/admin\/ticket-attachments(\/|$)/, "tickets"],
  [/^\/admin\/ticket-categories(\/|$)/, "ticket-categories"],
  [/^\/admin\/reviews(\/|$)/, "reviews"],
  [/^\/admin\/customers(\/|$)/, "customers"],
  [/^\/admin\/customer-groups(\/|$)/, "customers"],
  [/^\/admin\/wallets(\/|$)/, "customers"],
  [/^\/admin\/reports(\/|$)/, "reports"],
  [/^\/admin\/settings(\/|$)/, "settings"],
  [/^\/admin\/sales-channels(\/|$)/, "settings"],
  [/^\/admin\/regions(\/|$)/, "settings"],
  [/^\/admin\/currencies(\/|$)/, "settings"],
  [/^\/admin\/locales(\/|$)/, "settings"],
  [/^\/admin\/stores(\/|$)/, "settings"],
  [/^\/admin\/tax-providers(\/|$)/, "settings"],
  [/^\/admin\/tax-rates(\/|$)/, "settings"],
  [/^\/admin\/tax-regions(\/|$)/, "settings"],
  [/^\/admin\/api-keys(\/|$)/, "settings"],
  [/^\/admin\/notifications(\/|$)/, "settings"],
  [/^\/admin\/plugins(\/|$)/, "settings"],
  [/^\/admin\/feature-flags(\/|$)/, "settings"],
  [/^\/admin\/translations(\/|$)/, "settings"],
  [/^\/admin\/views(\/|$)/, "settings"],
  [/^\/admin\/workflows-executions(\/|$)/, "settings"],
  [/^\/admin\/search(\/|$)/, "settings"],
  [/^\/admin\/search-indexes(\/|$)/, "settings"],
  [/^\/admin\/index(\/|$)/, "settings"],
]

export function getAdminRequestPath(req: MedusaRequest): string {
  const rawOriginal =
    typeof req.originalUrl === "string" ? req.originalUrl.split("?")[0] : ""
  const baseUrl = typeof (req as any).baseUrl === "string" ? (req as any).baseUrl : ""
  const relPath = typeof req.path === "string" ? req.path.split("?")[0] : ""

  let resolved = ""
  if (baseUrl) {
    const cleanRel = relPath === "/" ? "" : relPath
    resolved = `${baseUrl}${cleanRel}`
  } else if (rawOriginal.startsWith("/admin")) {
    resolved = rawOriginal
  } else {
    resolved = relPath || rawOriginal
  }

  return resolved.replace(/\/{2,}/g, "/")
}

const resolveRequiredPermission = (
  path: string,
  method: string
): string | null => {
  const action = method.toUpperCase() === "GET" ? "read" : "write"
  for (const [pattern, resource] of ROUTE_RESOURCE_MAP) {
    if (pattern.test(path)) {
      return `${resource}:${action}`
    }
  }
  return null
}

export const hasPermission = (
  permissions: string[],
  required: string
): boolean => {
  if (permissions.includes("*")) {
    return true
  }
  const [resource, action] = required.split(":")
  if (
    (resource === "shipping-options" ||
      resource === "shipping-profiles" ||
      resource === "fulfillment-sets") &&
    (permissions.includes("shipping:*") ||
      (action && permissions.includes(`shipping:${action}`)))
  ) {
    return true
  }
  return (
    permissions.includes(required) || permissions.includes(`${resource}:*`)
  )
}

/**
 * Enforces active-status and role-based access control (RBAC) across `/admin/*`
 * routes, returning `403 Forbidden` when an admin user lacks permission or is
 * deactivated.
 */
export const enforceAdminRbac = async (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => {
  const path = getAdminRequestPath(req)
  if (
    path.startsWith("/admin/auth/login") ||
    path.startsWith("/admin/auth/logout")
  ) {
    return next()
  }

  const authContext = (req as any).auth_context
  if (!authContext?.actor_id || authContext.actor_type !== "user") {
    return next()
  }

  let userService: any = null
  try {
    userService = req.scope.resolve<any>(Modules.USER)
  } catch {
    if (process.env.NODE_ENV === "test") {
      return next()
    }
    return res.status(403).json({
      type: "forbidden",
      message: "Unable to verify admin RBAC permissions.",
    })
  }

  if (!userService?.retrieveUser) {
    if (process.env.NODE_ENV === "test") {
      return next()
    }
    return res.status(403).json({
      type: "forbidden",
      message: "Unable to verify admin RBAC permissions.",
    })
  }

  const user = await userService
    .retrieveUser(authContext.actor_id)
    .catch(() => null)
  if (!user) {
    return res.status(403).json({
      type: "forbidden",
      message: "Admin account not found.",
    })
  }

  const formatted = formatAdminUser(user)
  if (!formatted.is_active) {
    return res.status(403).json({
      type: "forbidden",
      message: "Admin account is deactivated.",
    })
  }

  if (
    /^\/admin\/users\/me\/?$/.test(path) ||
    (req.method.toUpperCase() === "GET" &&
      /^\/admin\/rbac\/me\/permissions\/?$/.test(path))
  ) {
    return next()
  }

  const required = resolveRequiredPermission(path, req.method)
  if (required === null) {
    if (!hasPermission(formatted.permissions, "*")) {
      return res.status(403).json({
        type: "forbidden",
        message: "Insufficient permissions to access this admin resource.",
      })
    }
    return next()
  }

  if (!hasPermission(formatted.permissions, required)) {
    return res.status(403).json({
      type: "forbidden",
      message: `Insufficient permissions: '${required}' required.`,
    })
  }

  return next()
}
