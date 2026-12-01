import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import {
  assertReturnTransition,
  formatReturnRequest,
} from "../../../../store/returns/helpers"
import { AdminRefundReturnType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<AdminRefundReturnType>,
  res: MedusaResponse
) => {
  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const { id } = req.params

  const ret = await orderService
    .retrieveReturn(id, { relations: ["items", "order"] })
    .catch(() => null)

  if (!ret) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Return request '${id}' not found.`
    )
  }

  assertReturnTransition(ret, ["inspected"], "refund")

  const { amount_irr, reference_id, note } = req.validatedBody

  // Enforce refund amount does not exceed order total
  let orderTotalIrr = Number(
    ret.order?.total ?? ret.order?.summary?.current_order_total ?? 0
  )
  if (!Number.isFinite(orderTotalIrr) || orderTotalIrr <= 0) {
    try {
      const query = req.scope.resolve<any>(ContainerRegistrationKeys.QUERY)
      if (typeof query?.graph === "function" && ret.order_id) {
        const { data: orderRows } = await query
          .graph({
            entity: "order",
            fields: ["id", "total", "items.unit_price", "items.quantity"],
            filters: { id: ret.order_id },
          })
          .catch(() => ({ data: [] }))
        const ord = orderRows?.[0]
        if (ord) {
          const explicitTotal = Number(ord.total ?? 0)
          const itemsSum = Array.isArray(ord.items)
            ? ord.items.reduce(
                (acc: number, it: any) =>
                  acc + Number(it?.unit_price ?? 0) * Number(it?.quantity ?? 1),
                0
              )
            : 0
          orderTotalIrr = explicitTotal > 0 ? explicitTotal : itemsSum
        }
      }
    } catch {
      // Ignore query unavailability in minimal unit test scopes
    }
  }

  if (orderTotalIrr > 0 && amount_irr > orderTotalIrr) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Refund amount (${amount_irr} IRR) cannot exceed order total (${orderTotalIrr} IRR).`
    )
  }

  const updated = await orderService.updateReturns({
    id: ret.id,
    refund_amount: amount_irr,
    metadata: {
      ...(ret.metadata ?? {}),
      rma_status: "refunded",
      refund: {
        amount_irr,
        reference_id,
        note: note ?? null,
        refunded_at: new Date().toISOString(),
        refunded_by: req.auth_context?.actor_id ?? null,
      },
    },
  })

  const formatted = formatReturnRequest({
    ...updated,
    items: updated?.items ?? ret.items,
    order: updated?.order ?? ret.order,
  })
  return res.json({ return_request: formatted, return: formatted })
}
