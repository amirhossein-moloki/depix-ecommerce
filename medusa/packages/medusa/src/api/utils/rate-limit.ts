import {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { normalizePhoneNumber } from "@medusajs/notification-sms"

export type RateLimitRule = {
  /** Redis/memory bucket identifier */
  bucket: string
  /** Window duration in seconds */
  windowSeconds: number
  /** Maximum requests allowed within the window */
  maxRequests: number
  /** Extracts key parts from request (returns [] if rule does not apply) */
  getKeys: (req: MedusaRequest) => string[]
}

export type RateLimiterOptions = {
  prefix: string
  message?: string
  rules: RateLimitRule[]
  redisClient?: any
}

type MemoryCounter = {
  count: number
  expiresAt: number
}

const MAX_MEMORY_STORE_ENTRIES = 10_000
const memoryStore = new Map<string, MemoryCounter>()

const INCREMENT_WITH_TTL_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`

let sharedRedisClient: any | null = null
let sharedRedisInitAttempted = false

function normalizeDigits(value: string): string {
  return value
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
}

export function normalizeRateLimitPhone(rawPhone: unknown): string | null {
  if (typeof rawPhone !== "string" && typeof rawPhone !== "number") {
    return null
  }
  const ascii = normalizeDigits(String(rawPhone)).trim()
  if (!ascii) {
    return null
  }
  const internationalNormalized = ascii.replace(/^0098/, "+98")
  const e164 = normalizePhoneNumber(internationalNormalized)
  if (!e164) {
    return null
  }
  return e164.toLowerCase()
}

function isTrustedProxyAddress(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, "").trim().toLowerCase()
  if (
    normalized === "::1" ||
    normalized === "localhost" ||
    normalized.startsWith("127.") ||
    normalized.startsWith("10.") ||
    normalized.startsWith("192.168.") ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe80:")
  ) {
    return true
  }
  if (normalized.startsWith("172.")) {
    const second = Number(normalized.split(".")[1])
    if (Number.isInteger(second) && second >= 16 && second <= 31) {
      return true
    }
  }
  return false
}

export function extractClientIp(req: MedusaRequest): string {
  const socketIp =
    (req as any).ip ||
    (req.socket as any)?.remoteAddress ||
    (req.connection as any)?.remoteAddress ||
    ""

  if (typeof socketIp === "string" && socketIp.trim() && !isTrustedProxyAddress(socketIp)) {
    return socketIp.trim()
  }

  const realIp = (req.headers as any)?.["x-real-ip"]
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim()
  }

  const xff = (req.headers as any)?.["x-forwarded-for"]
  if (typeof xff === "string" && xff.trim()) {
    const parts = xff
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
    const rightmost = parts[parts.length - 1]
    if (rightmost) return rightmost
  } else if (Array.isArray(xff) && xff.length > 0) {
    const parts = xff
      .flatMap((entry) => String(entry).split(","))
      .map((part) => part.trim())
      .filter(Boolean)
    const rightmost = parts[parts.length - 1]
    if (rightmost) return rightmost
  }

  return (typeof socketIp === "string" && socketIp.trim()) || "unknown"
}

function getRedisClient(explicitClient?: any): any | null {
  if (explicitClient) {
    return explicitClient
  }

  if (
    process.env.NODE_ENV === "test" &&
    process.env.RATE_LIMIT_USE_REDIS_IN_TEST !== "1"
  ) {
    return null
  }

  if (sharedRedisInitAttempted) {
    return sharedRedisClient
  }
  sharedRedisInitAttempted = true

  const redisUrl = process.env.REDIS_URL || process.env.MEDUSA_REDIS_URL
  if (!redisUrl) {
    return null
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Redis = require("ioredis")
    const client = new Redis(redisUrl, {
      lazyConnect: false,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1000,
    })
    client.on?.("error", () => {
      // Fail over cleanly to in-memory limiter if Redis drops
    })
    sharedRedisClient = client
  } catch {
    sharedRedisClient = null
  }

  return sharedRedisClient
}

export function getSharedRedisClient(): any | null {
  const client = getRedisClient()
  if (client && client.status === "ready") {
    return client
  }
  return null
}

export async function resetRateLimitRedisClient(): Promise<void> {
  const client = sharedRedisClient
  sharedRedisClient = null
  sharedRedisInitAttempted = false
  if (client) {
    try {
      await client.quit?.()
    } catch {
      client.disconnect?.()
    }
  }
}

function pruneAndCapMemoryStore(now: number): void {
  if (memoryStore.size < MAX_MEMORY_STORE_ENTRIES) {
    return
  }
  for (const [k, entry] of memoryStore.entries()) {
    if (entry.expiresAt <= now) {
      memoryStore.delete(k)
    }
  }
  while (memoryStore.size >= MAX_MEMORY_STORE_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value
    if (oldestKey === undefined) {
      break
    }
    memoryStore.delete(oldestKey)
  }
}

async function incrementCounter(
  key: string,
  windowSeconds: number,
  redisClient?: any
): Promise<{ count: number; retryAfterSeconds: number }> {
  const windowMs = windowSeconds * 1000
  const client = getRedisClient(redisClient)
  const canUseRedis =
    client &&
    typeof client.eval === "function" &&
    (Boolean(redisClient) || client.status === "ready")

  if (canUseRedis) {
    try {
      const result = (await client.eval(
        INCREMENT_WITH_TTL_LUA,
        1,
        key,
        String(windowMs)
      )) as [number | string, number | string]
      const count = Number(result?.[0] ?? 1)
      const pttl = Math.max(0, Number(result?.[1] ?? windowMs))
      return {
        count,
        retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
      }
    } catch {
      // Fall back to process memory on transient Redis error
    }
  }

  const now = Date.now()
  const existing = memoryStore.get(key)
  if (!existing || existing.expiresAt <= now) {
    pruneAndCapMemoryStore(now)
    const expiresAt = now + windowMs
    memoryStore.set(key, { count: 1, expiresAt })
    return {
      count: 1,
      retryAfterSeconds: windowSeconds,
    }
  }

  existing.count += 1
  return {
    count: existing.count,
    retryAfterSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
  }
}

export function resetInMemoryRateLimitStore(): void {
  memoryStore.clear()
}

/**
 * Creates a distributed Redis-backed (with in-memory fallback) rate limiting middleware.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const errorMessage =
    options.message ||
    "تعداد درخواست‌های شما بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید."

  return async function rateLimitMiddleware(
    req: MedusaRequest,
    res: MedusaResponse,
    next: MedusaNextFunction
  ) {
    let minRemaining = Number.POSITIVE_INFINITY
    let activeLimit = 0
    let activeReset = 0

    for (const rule of options.rules) {
      const rawKeys = rule.getKeys(req).filter((k) => Boolean(k && k.trim()))
      for (const rawKey of rawKeys) {
        const redisKey = `ratelimit:${options.prefix}:${rule.bucket}:${rawKey}`
        const { count, retryAfterSeconds } = await incrementCounter(
          redisKey,
          rule.windowSeconds,
          options.redisClient
        )
        const remaining = Math.max(0, rule.maxRequests - count)

        if (remaining < minRemaining) {
          minRemaining = remaining
          activeLimit = rule.maxRequests
          activeReset = Math.floor(Date.now() / 1000) + retryAfterSeconds
        }

        if (count > rule.maxRequests) {
          res.setHeader?.("Retry-After", String(retryAfterSeconds))
          res.setHeader?.("X-RateLimit-Limit", String(rule.maxRequests))
          res.setHeader?.("X-RateLimit-Remaining", "0")
          res.setHeader?.("X-RateLimit-Reset", String(activeReset))
          return res.status(429).json({
            type: "too_many_requests",
            code: "rate_limit_exceeded",
            message: errorMessage,
            retry_after: retryAfterSeconds,
          })
        }
      }
    }

    if (activeLimit > 0) {
      res.setHeader?.("X-RateLimit-Limit", String(activeLimit))
      res.setHeader?.(
        "X-RateLimit-Remaining",
        String(Number.isFinite(minRemaining) ? minRemaining : activeLimit)
      )
      res.setHeader?.("X-RateLimit-Reset", String(activeReset))
    }

    return next()
  }
}

function getPhoneAndIpKeys(req: MedusaRequest): {
  ip: string
  phone: string | null
} {
  const ip = extractClientIp(req)
  const body = (req as any).validatedBody ?? (req.body as any) ?? {}
  const phone = normalizeRateLimitPhone(body?.phone)
  return { ip, phone }
}

function getIdentifierAndIpKeys(req: MedusaRequest): {
  ip: string
  identifier: string | null
} {
  const ip = extractClientIp(req)
  const body = (req as any).validatedBody ?? (req.body as any) ?? {}
  const rawEmail =
    typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
  const rawUser =
    typeof body?.username === "string"
      ? body.username.trim().toLowerCase()
      : typeof body?.identifier === "string"
        ? body.identifier.trim().toLowerCase()
        : ""
  const identifier = rawEmail || rawUser || null
  return { ip, identifier }
}

export const otpSendRateLimiter = createRateLimiter({
  prefix: "otp_send",
  message:
    "تعداد درخواست ارسال کد تایید بیش از حد مجاز است. لطفاً یک دقیقه صبر کنید.",
  rules: [
    {
      bucket: "phone",
      windowSeconds: 60,
      maxRequests: 3,
      getKeys: (req) => {
        const { phone } = getPhoneAndIpKeys(req)
        return phone ? [phone] : []
      },
    },
    {
      bucket: "ip_phone",
      windowSeconds: 60,
      maxRequests: 3,
      getKeys: (req) => {
        const { ip, phone } = getPhoneAndIpKeys(req)
        return phone ? [`${ip}:${phone}`] : []
      },
    },
    {
      bucket: "ip",
      windowSeconds: 60,
      maxRequests: 10,
      getKeys: (req) => [extractClientIp(req)],
    },
  ],
})

export const otpVerifyRateLimiter = createRateLimiter({
  prefix: "otp_verify",
  message:
    "تعداد تلاش‌های ناموفق تایید کد بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید.",
  rules: [
    {
      bucket: "phone",
      windowSeconds: 300,
      maxRequests: 5,
      getKeys: (req) => {
        const { phone } = getPhoneAndIpKeys(req)
        return phone ? [phone] : []
      },
    },
    {
      bucket: "ip_phone",
      windowSeconds: 300,
      maxRequests: 5,
      getKeys: (req) => {
        const { ip, phone } = getPhoneAndIpKeys(req)
        return phone ? [`${ip}:${phone}`] : []
      },
    },
    {
      bucket: "ip",
      windowSeconds: 300,
      maxRequests: 20,
      getKeys: (req) => [extractClientIp(req)],
    },
  ],
})

export const adminLoginRateLimiter = createRateLimiter({
  prefix: "admin_login",
  message:
    "تعداد تلاش‌های ورود بیش از حد مجاز است. لطفاً چند دقیقه دیگر دوباره تلاش کنید.",
  rules: [
    {
      bucket: "identifier",
      windowSeconds: 300,
      maxRequests: 5,
      getKeys: (req) => {
        const { identifier } = getIdentifierAndIpKeys(req)
        return identifier ? [identifier] : []
      },
    },
    {
      bucket: "ip_identifier",
      windowSeconds: 300,
      maxRequests: 5,
      getKeys: (req) => {
        const { ip, identifier } = getIdentifierAndIpKeys(req)
        return identifier ? [`${ip}:${identifier}`] : []
      },
    },
    {
      bucket: "ip",
      windowSeconds: 300,
      maxRequests: 15,
      getKeys: (req) => [extractClientIp(req)],
    },
  ],
})

export const supportAttachmentRateLimiter = createRateLimiter({
  prefix: "support_attachment",
  message:
    "تعداد درخواست‌های آپلود یا دانلود پیوست تیکت بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید.",
  rules: [
    {
      bucket: "actor_or_ip",
      windowSeconds: 60,
      maxRequests: 20,
      getKeys: (req) => {
        const actorId = (req as any).auth_context?.actor_id
        return actorId ? [`actor:${actorId}`] : [`ip:${extractClientIp(req)}`]
      },
    },
    {
      bucket: "ip",
      windowSeconds: 60,
      maxRequests: 40,
      getKeys: (req) => [extractClientIp(req)],
    },
  ],
})
