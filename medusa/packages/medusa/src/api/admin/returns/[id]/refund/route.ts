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
  withReturnLock,
} from "../../../../store/returns/helpers"
import { AdminRefundReturnType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<AdminRefundReturnType>,
  res: MedusaResponse
) => {
  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const { id } = req.params
  const { amount_irr, reference_id, note } = req.validatedBody

  if (!Number.isInteger(amount_irr) || amount_irr <= 0) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Refund amount_irr must be a positive integer."
    )
  }

  return await withReturnLock(`return:${id}`, async () => {
    const ret = await orderService
      .retrieveReturn(id, { relations: ["items", "order"] })
      .catch(() => null)

    if (!ret) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Return request '${id}' not found.`
      )
    }

    const executeRefund = async () => {
      const latestRet =
        (await orderService
          .retrieveReturn(id, { relations: ["items", "order"] })
          .catch(() => null)) ?? ret

      const existingRefund = latestRet?.metadata?.refund
      const cleanRef = String(reference_id).trim()

      if (
        (latestRet?.metadata?.rma_status === "refunded" ||
          existingRefund?.reference_id) &&
        String(existingRefund?.reference_id || "").trim() === cleanRef
      ) {
        if (Number(existingRefund?.amount_irr) === amount_irr) {
          const formattedExisting = formatReturnRequest(latestRet)
          return res.json({
            return_request: formattedExisting,
            return: formattedExisting,
          })
        }
        throw new MedusaError(
          MedusaError.Types.CONFLICT,
          `Refund reference_id '${cleanRef}' was already recorded with a different amount.`
        )
      }

      assertReturnTransition(latestRet, ["inspected"], "refund")

      // Enforce cumulative multi-return refund amount does not exceed order total
      let orderTotalIrr = Number(
        latestRet.order?.total ??
          latestRet.order?.summary?.current_order_total ??
          0
      )
      if (!Number.isFinite(orderTotalIrr) || orderTotalIrr <= 0) {
        try {
          const query = req.scope.resolve<any>(ContainerRegistrationKeys.QUERY)
          if (typeof query?.graph === "function" && latestRet.order_id) {
            const { data: orderRows } = await query
              .graph({
                entity: "order",
                fields: ["id", "total", "items.unit_price", "items.quantity"],
                filters: { id: latestRet.order_id },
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

      const orderReturns =
        latestRet.order_id && typeof orderService.listReturns === "function"
          ? await orderService
              .listReturns({ order_id: latestRet.order_id }, { relations: ["items"] })
              .catch(() => [])
          : []

      let alreadyRefundedIrr = 0
      for (const other of Array.isArray(orderReturns) ? orderReturns : []) {
        if (!other || other.id === latestRet.id) continue
        const otherRefund = other?.metadata?.refund
        if (!otherRefund) continue
        if (
          otherRefund.reference_id &&
          String(otherRefund.reference_id).trim() === cleanRef
        ) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Refund reference_id '${cleanRef}' has already been used.`
          )
        }
        const otherStatus = String(
          other?.metadata?.rma_status || other?.status || ""
        ).toLowerCase()
        if (otherStatus !== "canceled" && otherStatus !== "rejected") {
          const prevAmt = Number(otherRefund.amount_irr ?? 0)
          if (Number.isFinite(prevAmt) && prevAmt > 0) {
            alreadyRefundedIrr += prevAmt
          }
        }
      }

      if (
        orderTotalIrr > 0 &&
        alreadyRefundedIrr + amount_irr > orderTotalIrr
      ) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Cumulative refund amount (${alreadyRefundedIrr + amount_irr} IRR) cannot exceed order total (${orderTotalIrr} IRR).`
        )
      }

      const updated = await orderService.updateReturns({
        id: latestRet.id,
        refund_amount: amount_irr,
        metadata: {
          ...(latestRet.metadata ?? {}),
          rma_status: "refunded",
          refund: {
            amount_irr,
            reference_id: cleanRef,
            note: note ?? null,
            refunded_at: new Date().toISOString(),
            refunded_by: req.auth_context?.actor_id ?? null,
          },
        },
      })

      const formatted = formatReturnRequest({
        ...updated,
        items: updated?.items ?? latestRet.items,
        order: updated?.order ?? latestRet.order,
      })
      return res.json({ return_request: formatted, return: formatted })
    }

    return ret.order_id
      ? await withReturnLock(`order:${ret.order_id}`, executeRefund)
      : await executeRefund()
  })
}
