import {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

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

const memoryStore = new Map<string, MemoryCounter>()

const INCREMENT_WITH_TTL_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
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
  const ascii = normalizeDigits(String(rawPhone))
    .trim()
    .replace(/[\s\-()]/g, "")
  if (!ascii) {
    return null
  }
  if (ascii.startsWith("+98")) {
    return ascii
  }
  if (ascii.startsWith("0098")) {
    return `+98${ascii.slice(4)}`
  }
  if (ascii.startsWith("98") && ascii.length >= 12) {
    return `+${ascii}`
  }
  if (ascii.startsWith("09") && ascii.length === 11) {
    return `+98${ascii.slice(1)}`
  }
  if (ascii.startsWith("9") && ascii.length === 10) {
    return `+98${ascii}`
  }
  return ascii.toLowerCase()
}

export function extractClientIp(req: MedusaRequest): string {
  const xff = (req.headers as any)?.["x-forwarded-for"]
  if (typeof xff === "string" && xff.trim()) {
    const first = xff.split(",")[0]?.trim()
    if (first) return first
  } else if (Array.isArray(xff) && xff[0]) {
    const first = String(xff[0]).split(",")[0]?.trim()
    if (first) return first
  }

  const realIp = (req.headers as any)?.["x-real-ip"]
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim()
  }

  return (
    (req as any).ip ||
    (req.socket as any)?.remoteAddress ||
    (req.connection as any)?.remoteAddress ||
    "unknown"
  )
}

function getRedisClient(explicitClient?: any): any | null {
  if (explicitClient) {
    return explicitClient
  }

  if (process.env.NODE_ENV === "test") {
    return null
  }

  if (sharedRedisInitAttempted) {
    return sharedRedisClient
  }
  sharedRedisInitAttempted = true

  const redisUrl = process.env.REDIS_URL
  if (!redisUrl) {
    return null
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Redis = require("ioredis")
    const client = new Redis(redisUrl, {
      lazyConnect: true,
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

async function incrementCounter(
  key: string,
  windowSeconds: number,
  redisClient?: any
): Promise<{ count: number; retryAfterSeconds: number }> {
  const windowMs = windowSeconds * 1000
  const client = getRedisClient(redisClient)

  if (client && typeof client.eval === "function") {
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
  const raw = body?.email ?? body?.username
  const identifier =
    typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null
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
