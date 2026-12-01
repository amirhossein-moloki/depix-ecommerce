import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  ConfigModule,
  IAuthModuleService,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import { createCustomerAccountWorkflow } from "@medusajs/core-flows"
import { normalizePhoneNumber } from "@medusajs/notification-sms"
import { generateJwtTokenForAuthIdentity } from "../../utils/generate-jwt-token"
import {
  isSkipOtpEnabled,
  memoryOtpAttemptStore,
  memoryOtpStore,
} from "../send-otp/route"
import { VerifyOtpRequestType } from "../validators"

const MAX_OTP_VERIFY_ATTEMPTS = 5

async function recordFailedOtpAttempt(
  req: MedusaRequest<VerifyOtpRequestType>,
  cacheKey: string,
  attemptCacheKey: string
): Promise<number> {
  const ttlSeconds = 300
  let attempts = 0

  try {
    const cacheService = req.scope?.resolve<any>(Modules.CACHE)
    if (cacheService && typeof cacheService.get === "function") {
      const existing = await cacheService.get(attemptCacheKey).catch(() => null)
      attempts = Number(existing?.count ?? existing ?? 0) + 1
      await cacheService.set?.(attemptCacheKey, { count: attempts }, ttlSeconds)
    }
  } catch {
    // Fallback to memory attempt tracking
  }

  if (attempts === 0) {
    const mem = memoryOtpAttemptStore.get(attemptCacheKey)
    const base = mem && mem.expiresAt > Date.now() ? mem.count : 0
    attempts = base + 1
    memoryOtpAttemptStore.set(attemptCacheKey, {
      count: attempts,
      expiresAt: Date.now() + ttlSeconds * 1000,
    })
  }

  if (attempts >= MAX_OTP_VERIFY_ATTEMPTS) {
    try {
      const cacheService = req.scope?.resolve<any>(Modules.CACHE)
      await cacheService?.invalidate?.(cacheKey)
      await cacheService?.invalidate?.(attemptCacheKey)
    } catch {
      // Ignore cache cleanup errors
    }
    memoryOtpStore.delete(cacheKey)
    memoryOtpAttemptStore.delete(attemptCacheKey)
  }

  return attempts
}

async function clearOtpState(
  req: MedusaRequest<VerifyOtpRequestType>,
  cacheKey: string,
  attemptCacheKey: string
): Promise<void> {
  try {
    const cacheService = req.scope?.resolve<any>(Modules.CACHE)
    if (cacheService && typeof cacheService.invalidate === "function") {
      await cacheService.invalidate(cacheKey)
      await cacheService.invalidate(attemptCacheKey)
    }
  } catch {
    // ignore
  }
  memoryOtpStore.delete(cacheKey)
  memoryOtpAttemptStore.delete(attemptCacheKey)
}

export const POST = async (
  req: MedusaRequest<VerifyOtpRequestType>,
  res: MedusaResponse
) => {
  const { phone, code } = req.validatedBody || (req.body as any)

  if (!phone || !code) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Both phone number and OTP code are required"
    )
  }

  const normalizedPhone = normalizePhoneNumber(phone)
  if (!normalizedPhone) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Invalid phone number format: ${phone}`
    )
  }

  const skipOtp = isSkipOtpEnabled()
  const cleanCode = code.toString().trim()
  const isDevBypass = skipOtp && cleanCode === "00000"

  const cacheKey = `otp:phone:${normalizedPhone}`
  const attemptCacheKey = `otp:attempts:${normalizedPhone}`
  let storedCode: string | undefined

  // Retrieve code from Cache service or memory store fallback
  try {
    const cacheService = req.scope.resolve<any>(Modules.CACHE)
    if (cacheService && typeof cacheService.get === "function") {
      const cached = await cacheService.get(cacheKey)
      if (cached && typeof cached === "object") {
        storedCode = cached.code
      } else if (typeof cached === "string") {
        storedCode = cached
      }
    }
  } catch {
    // ignore and check memoryOtpStore
  }

  if (!storedCode) {
    const memoryData = memoryOtpStore.get(cacheKey)
    if (memoryData && memoryData.expiresAt > Date.now()) {
      storedCode = memoryData.code
    }
  }

  if (!isDevBypass) {
    if (!storedCode || storedCode !== cleanCode) {
      const attempts = storedCode
        ? await recordFailedOtpAttempt(req, cacheKey, attemptCacheKey)
        : 0
      if (attempts >= MAX_OTP_VERIFY_ATTEMPTS) {
        return res.status(429).json({
          type: "too_many_requests",
          code: "otp_attempts_exceeded",
          message:
            "تعداد تلاش‌های ناموفق بیش از حد مجاز بود و کد منقضی شد. لطفاً کد جدید دریافت کنید.",
        })
      }
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Invalid or expired OTP code"
      )
    }
  }

  // Clear OTP code and attempt counters from cache / store after verification
  await clearOtpState(req, cacheKey, attemptCacheKey)

  // Search for existing Customer by phone
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const localPhone = normalizePhoneNumber(phone, { format: "local" })

  const { data: customers } = await query.graph({
    entity: "customer",
    fields: ["id", "email", "phone", "first_name", "last_name", "has_account", "metadata"],
    filters: {
      phone: [normalizedPhone, localPhone, phone],
    },
  })

  let customer = customers?.[0]
  if (customer?.metadata?.is_blocked === true) {
    return res.status(403).json({
      type: "forbidden",
      code: "account_blocked",
      message: "حساب کاربری شما مسدود شده است.",
    })
  }
  const authModule: IAuthModuleService = req.scope.resolve(Modules.AUTH)

  // Find or create AuthIdentity associated with this phone number
  let authIdentity: any
  try {
    const authIdentities = await authModule.listAuthIdentities({
      provider_identities: {
        entity_id: normalizedPhone,
      },
    })
    authIdentity = authIdentities?.[0]
  } catch {
    // list error
  }

  if (!customer) {
    // Account does not exist: Create Auth Identity & Customer Account
    if (!authIdentity) {
      authIdentity = await authModule.createAuthIdentities({
        provider_identities: [
          {
            provider: "phone",
            entity_id: normalizedPhone,
          },
        ],
      })
    }

    const createCustomers = createCustomerAccountWorkflow(req.scope)
    const { result: newCustomer } = await createCustomers.run({
      input: {
        authIdentityId: authIdentity.id,
        customerData: {
          phone: normalizedPhone,
        },
      },
    })

    customer = newCustomer
    authIdentity = {
      ...authIdentity,
      app_metadata: {
        ...(authIdentity.app_metadata || {}),
        customer_id: newCustomer.id,
      },
    }
  } else {
    // Customer exists: Ensure Auth Identity exists and customer_id is set in app_metadata
    if (!authIdentity) {
      authIdentity = await authModule.createAuthIdentities({
        app_metadata: {
          customer_id: customer.id,
        },
        provider_identities: [
          {
            provider: "phone",
            entity_id: normalizedPhone,
          },
        ],
      })
    } else if (authIdentity.app_metadata?.customer_id !== customer.id) {
      authIdentity = await authModule.updateAuthIdentities({
        id: authIdentity.id,
        app_metadata: {
          ...(authIdentity.app_metadata || {}),
          customer_id: customer.id,
        },
      })
    }
  }

  // Generate JWT Bearer Token
  const { http } = req.scope.resolve<ConfigModule>(
    ContainerRegistrationKeys.CONFIG_MODULE
  ).projectConfig

  const token = await generateJwtTokenForAuthIdentity(
    {
      authIdentity,
      actorType: "customer",
      authProvider: "phone",
      container: req.scope,
    },
    {
      secret: http.jwtSecret!,
      expiresIn: http.jwtExpiresIn,
      options: http.jwtOptions,
    }
  )

  return res.status(200).json({
    token,
    customer,
  })
}
