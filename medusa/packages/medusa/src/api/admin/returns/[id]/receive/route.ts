import {
  beginReceiveReturnWorkflow,
  cancelReturnReceiveWorkflow,
} from "@medusajs/core-flows"
import { HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  promiseAll,
  remoteQueryObjectFromString,
  ReturnStatus,
} from "@medusajs/framework/utils"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  assertReturnTransition,
  formatReturnRequest,
  withReturnLock,
} from "../../../../store/returns/helpers"

export const POST = async (
  req: AuthenticatedMedusaRequest<
    HttpTypes.AdminInitiateReceiveReturn & {
      received_at?: string | Date
      internal_note?: string
      description?: string
      metadata?: Record<string, unknown> | null
    },
    HttpTypes.SelectParams
  >,
  res: MedusaResponse
) => {
  const remoteQuery = req.scope.resolve(ContainerRegistrationKeys.REMOTE_QUERY)
  const orderModuleService = req.scope.resolve<any>(Modules.ORDER)

  const { id } = req.params
  const body = (req.validatedBody ?? req.body ?? {}) as any

  return await withReturnLock(`return:${id}`, async () => {
    const existing = await orderModuleService
      .retrieveReturn(id, { relations: ["items", "order"] })
      .catch(() => null)

    if (!existing) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Return request '${id}' not found.`
      )
    }

    // RMA flow: if created via /store/returns (has metadata.rma_status) or received_at is provided
    if (existing.metadata?.rma_status || body.received_at !== undefined) {
      assertReturnTransition(
        existing,
        ["requested", "approved", "shipped"],
        "receive"
      )
      const receivedAt = body.received_at
        ? new Date(body.received_at)
        : new Date()
      if (Number.isNaN(receivedAt.getTime())) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "Invalid received_at timestamp."
        )
      }
      const nextMetadata: Record<string, unknown> = {
        ...(existing.metadata ?? {}),
        ...(body.metadata && typeof body.metadata === "object"
          ? body.metadata
          : {}),
        rma_status: "received",
        received_by: req.auth_context?.actor_id ?? null,
      }
      if (body.internal_note !== undefined) {
        nextMetadata.receive_note = body.internal_note
        nextMetadata.admin_note = body.internal_note
      } else if (body.description !== undefined) {
        nextMetadata.receive_note = body.description
      }

      const updated = await orderModuleService.updateReturns({
        id: existing.id,
        status: ReturnStatus.RECEIVED,
        received_at: receivedAt,
        metadata: nextMetadata,
      })

      const formatted = formatReturnRequest({
        ...updated,
        items: updated?.items ?? existing.items,
        order: updated?.order ?? existing.order,
      })
      return res.json({
        return_request: formatted,
        return: formatted,
      })
    }

    const workflow = beginReceiveReturnWorkflow(req.scope)
    const { result } = await workflow.run({
      input: {
        ...req.validatedBody,
        return_id: id,
      },
    })

    const queryObject = remoteQueryObjectFromString({
      entryPoint: "return",
      variables: {
        id: result.return_id,
        filters: {
          ...req.filterableFields,
        },
      },
      fields: req.queryConfig.fields,
    })

    const [order, orderReturn] = await promiseAll([
      orderModuleService.retrieveOrder(result.order_id),
      remoteQuery(queryObject),
    ])

    return res.json({
      order,
      return: orderReturn[0],
    })
  })
}

export const DELETE = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse<HttpTypes.AdminReturnDeleteResponse>
) => {
  const { id } = req.params

  await cancelReturnReceiveWorkflow(req.scope).run({
    input: {
      return_id: id,
    },
  })

  res.status(200).json({
    id,
    object: "return",
    deleted: true,
  })
}
