import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { refetchCustomer } from "../helpers"
import { MedusaError } from "@medusajs/framework/utils"
import { updateCustomersWorkflow } from "@medusajs/core-flows"
import { HttpTypes } from "@medusajs/framework/types"
import { normalizePhoneNumber } from "@medusajs/notification-sms"

const ADMIN_PROTECTED_CUSTOMER_METADATA_PREFIXES = ["blocked_"]
const ADMIN_PROTECTED_CUSTOMER_METADATA_KEYS = new Set(["is_blocked"])

function isProtectedCustomerMetadataKey(key: string): boolean {
  return (
    ADMIN_PROTECTED_CUSTOMER_METADATA_KEYS.has(key) ||
    ADMIN_PROTECTED_CUSTOMER_METADATA_PREFIXES.some((prefix) =>
      key.startsWith(prefix)
    )
  )
}

function sanitizeCustomerSelfMetadata(
  incomingMetadata: Record<string, unknown>,
  existingMetadata?: Record<string, unknown> | null
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(incomingMetadata)) {
    if (!isProtectedCustomerMetadataKey(key)) {
      sanitized[key] = value
    }
  }
  if (existingMetadata && typeof existingMetadata === "object") {
    for (const [key, value] of Object.entries(existingMetadata)) {
      if (isProtectedCustomerMetadataKey(key)) {
        sanitized[key] = value
      }
    }
  }
  return sanitized
}

export const GET = async (
  req: AuthenticatedMedusaRequest<HttpTypes.StoreGetCustomerParams>,
  res: MedusaResponse<HttpTypes.StoreCustomerResponse>
) => {
  const id = req.auth_context.actor_id
  const customer = await refetchCustomer(id, req.scope, req.queryConfig.fields)

  if (!customer) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Customer with id: ${id} was not found`
    )
  }

  res.json({ customer })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.StoreUpdateCustomer,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreCustomerResponse>
) => {
  const customerId = req.auth_context.actor_id
  const rawUpdate: Record<string, unknown> = { ...(req.validatedBody || {}) }

  const needsExistingLookup =
    rawUpdate.phone !== undefined || rawUpdate.metadata !== undefined

  let existingCustomer: any = null
  if (needsExistingLookup) {
    existingCustomer = await refetchCustomer(customerId, req.scope, [
      "id",
      "phone",
      "metadata",
    ])
    if (!existingCustomer) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Customer with id: ${customerId} was not found`
      )
    }
  }

  if (rawUpdate.phone !== undefined) {
    const incomingPhone =
      typeof rawUpdate.phone === "string" ? rawUpdate.phone.trim() : ""
    const currentPhone =
      typeof existingCustomer?.phone === "string"
        ? existingCustomer.phone.trim()
        : ""
    const normalizedIncoming = incomingPhone
      ? normalizePhoneNumber(incomingPhone)
      : ""
    const normalizedCurrent = currentPhone
      ? normalizePhoneNumber(currentPhone)
      : ""

    if (normalizedIncoming !== normalizedCurrent || incomingPhone !== currentPhone && (!normalizedIncoming || normalizedIncoming !== normalizedCurrent)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Phone number cannot be changed without OTP verification."
      )
    }
    delete rawUpdate.phone
  }

  if (rawUpdate.metadata && typeof rawUpdate.metadata === "object") {
    rawUpdate.metadata = sanitizeCustomerSelfMetadata(
      rawUpdate.metadata as Record<string, unknown>,
      existingCustomer?.metadata as Record<string, unknown> | undefined
    )
  } else if (rawUpdate.metadata === null) {
    const preserved = sanitizeCustomerSelfMetadata(
      {},
      existingCustomer?.metadata as Record<string, unknown> | undefined
    )
    rawUpdate.metadata = Object.keys(preserved).length > 0 ? preserved : null
  }

  await updateCustomersWorkflow(req.scope).run({
    input: {
      selector: { id: customerId },
      update: rawUpdate,
    },
  })

  const customer = await refetchCustomer(
    customerId,
    req.scope,
    req.queryConfig.fields
  )
  res.status(200).json({ customer })
}
