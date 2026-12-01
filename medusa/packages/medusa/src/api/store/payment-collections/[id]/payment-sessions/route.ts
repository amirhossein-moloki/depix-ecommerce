import { createPaymentSessionsWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import { assertCartObjectOwnership } from "../../../carts/helpers"
import { refetchPaymentCollection } from "../../helpers"
import { HttpTypes } from "@medusajs/framework/types"

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.StoreInitializePaymentSession,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StorePaymentCollectionResponse>
) => {
  const collectionId = req.params.id
  let col: any = null
  try {
    const remoteQuery = req.scope.resolve<any>(
      ContainerRegistrationKeys.REMOTE_QUERY
    )
    if (typeof remoteQuery === "function") {
      const rows = await remoteQuery(
        remoteQueryObjectFromString({
          entryPoint: "payment_collection",
          variables: { filters: { id: collectionId } },
          fields: ["id", "cart.id", "cart.customer_id"],
        })
      ).catch(() => [])
      col = Array.isArray(rows) ? rows[0] : rows?.rows?.[0]
    }
  } catch {
    col = null
  }

  if (!col) {
    try {
      const query = req.scope.resolve<any>(ContainerRegistrationKeys.QUERY)
      if (typeof query?.graph === "function") {
        const { data } = await query
          .graph({
            entity: "payment_collection",
            filters: { id: collectionId },
            fields: ["id", "cart.id", "cart.customer_id"],
          })
          .catch(() => ({ data: [] }))
        col = data?.[0] ?? null
      }
    } catch {
      col = null
    }
  }

  if (col?.cart) {
    assertCartObjectOwnership(col.cart, req.auth_context)
  }
  const validated = (req.validatedBody ?? req.body ?? {}) as {
    provider_id: string
    data?: Record<string, unknown>
  }
  const { provider_id, data } = validated

  // Strip client-spoofable financial or wallet identity fields from session data
  const sanitizedData: Record<string, unknown> = {}
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data)) {
      if (k !== "amount" && k !== "wallet_id" && k !== "customer_id") {
        sanitizedData[k] = v
      }
    }
  }
  if (req.auth_context?.actor_id) {
    sanitizedData.customer_id = req.auth_context.actor_id
  }

  const workflowInput = {
    payment_collection_id: collectionId,
    provider_id,
    customer_id: req.auth_context?.actor_id,
    data: sanitizedData,
  }

  await createPaymentSessionsWorkflow(req.scope).run({
    input: workflowInput,
  })

  const paymentCollection = await refetchPaymentCollection(
    collectionId,
    req.scope,
    req.queryConfig.fields
  )

  res.status(200).json({
    payment_collection: paymentCollection as HttpTypes.StorePaymentCollection,
  })
}
