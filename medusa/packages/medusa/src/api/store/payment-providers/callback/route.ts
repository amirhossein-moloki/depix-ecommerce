import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"

/**
 * Handle PSP gateway callbacks/redirects and perform mandatory server-side verification.
 * POST/GET /store/payment-providers/callback
 */
export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const actorId = req.auth_context?.actor_id
  const actorType = req.auth_context?.actor_type
  if (!actorId || (actorType && actorType !== "customer")) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required for payment provider callback."
    )
  }

  const { gateway, session_id, payment_collection_id, ...callbackParams } =
    (req.body as Record<string, unknown>) || {}

  if (!gateway) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Gateway parameter 'gateway' is required for payment callback."
    )
  }

  if (!payment_collection_id || !session_id) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Parameters 'payment_collection_id' and 'session_id' are required for payment callback verification."
    )
  }

  const paymentModuleService = req.scope.resolve<any>(Modules.PAYMENT)

  // Verify session belongs to payment_collection_id AND caller owns the linked cart or order
  const collectionId = String(payment_collection_id)
  const sessionId = String(session_id)

  let collection: any = null
  try {
    const query = req.scope.resolve<any>(ContainerRegistrationKeys.QUERY)
    if (typeof query?.graph === "function") {
      const { data } = await query.graph({
        entity: "payment_collection",
        filters: { id: collectionId },
        fields: [
          "id",
          "payment_sessions.id",
          "payment_sessions.provider_id",
          "cart.id",
          "cart.customer_id",
          "order.id",
          "order.customer_id",
        ],
      })
      collection = data?.[0] ?? null
    }
  } catch {
    collection = null
  }

  if (!collection) {
    try {
      const remoteQuery = req.scope.resolve<any>(
        ContainerRegistrationKeys.REMOTE_QUERY
      )
      if (typeof remoteQuery === "function") {
        const rows = await remoteQuery(
          remoteQueryObjectFromString({
            entryPoint: "payment_collection",
            variables: { filters: { id: collectionId } },
            fields: [
              "id",
              "payment_sessions.id",
              "payment_sessions.provider_id",
              "cart.id",
              "cart.customer_id",
              "order.id",
              "order.customer_id",
            ],
          })
        )
        collection = Array.isArray(rows) ? rows[0] : rows?.rows?.[0]
      }
    } catch {
      collection = null
    }
  }

  if (!collection && typeof paymentModuleService?.retrievePaymentCollection === "function") {
    collection = await paymentModuleService
      .retrievePaymentCollection(collectionId, {
        relations: ["payment_sessions"],
      })
      .catch(() => null)
  }

  if (!collection) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment collection '${collectionId}' was not found.`
    )
  }

  const sessions = Array.isArray(collection.payment_sessions)
    ? collection.payment_sessions
    : []
  const matchedSession = sessions.find((s: any) => s?.id === sessionId)
  if (!matchedSession) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment session '${sessionId}' does not belong to collection '${collectionId}'.`
    )
  }

  const ownerCustomerId =
    collection.order?.customer_id ?? collection.cart?.customer_id ?? null
  if (!ownerCustomerId || String(ownerCustomerId) !== String(actorId)) {
    throw new MedusaError(
      MedusaError.Types.FORBIDDEN,
      "You are not authorized to authorize this payment session."
    )
  }

  // Strip sensitive wallet/amount keys from client callback parameters
  const safeCallbackParams: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(callbackParams)) {
    if (k !== "wallet_id" && k !== "amount" && k !== "customer_id") {
      safeCallbackParams[k] = v
    }
  }

  try {
    // Process authorization/verification via Medusa Payment Module
    const session = await paymentModuleService.authorizePaymentSession(
      sessionId,
      {
        callbackData: safeCallbackParams,
        gateway,
      }
    )

    return res.status(200).json({
      success: true,
      status: (session as any)?.status,
      session_id: session?.id,
      message: "Payment callback processed and verified.",
    })
  } catch (error: any) {
    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      `Payment verification failed after callback: ${error.message}`
    )
  }
}

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const queryParams = req.query as Record<string, unknown>
  req.body = queryParams
  return POST(req, res)
}
