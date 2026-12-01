import { cancelReturnWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import {
  assertReturnTransition,
  formatReturnRequest,
  withReturnLock,
} from "../../../../store/returns/helpers"
import { AdminPostCancelReturnReqSchemaType } from "../../validators"
import { HttpTypes } from "@medusajs/framework/types"

export const POST = async (
  req: AuthenticatedMedusaRequest<AdminPostCancelReturnReqSchemaType>,
  res: MedusaResponse<HttpTypes.AdminReturnResponse & { return_request?: any }>
) => {
  const { id } = req.params

  return await withReturnLock(`return:${id}`, async () => {
    const orderService = req.scope.resolve<any>(Modules.ORDER)
    const existing = await orderService
      .retrieveReturn(id, { relations: ["items", "order"] })
      .catch(() => null)
    if (!existing) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Return request '${id}' not found.`
      )
    }

    assertReturnTransition(
      existing,
      ["requested", "approved", "shipped", "received"],
      "cancel"
    )

    const workflow = cancelReturnWorkflow(req.scope)
    const { result } = await workflow.run({
      input: {
        ...req.validatedBody,
        return_id: id,
      },
    })

    const synced = await orderService
      .updateReturns({
        id: existing.id,
        metadata: {
          ...(existing.metadata ?? {}),
          rma_status: "canceled",
          canceled_at: new Date().toISOString(),
          canceled_by: req.auth_context?.actor_id ?? null,
        },
      })
      .catch(() => result)

    const formatted = formatReturnRequest({
      ...(synced ?? result),
      items: (synced as any)?.items ?? existing.items,
      order: (synced as any)?.order ?? existing.order,
    })

    return res.status(200).json({
      return: formatted as HttpTypes.AdminReturn,
      return_request: formatted,
    })
  })
}
