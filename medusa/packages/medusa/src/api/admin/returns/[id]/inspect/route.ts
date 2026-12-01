import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import {
  assertReturnTransition,
  formatReturnRequest,
  restoreSellableReturnInventory,
  withReturnLock,
} from "../../../../store/returns/helpers"
import { AdminInspectReturnType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<AdminInspectReturnType>,
  res: MedusaResponse
) => {
  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const { id } = req.params

  return await withReturnLock(`return:${id}`, async () => {
    const ret = await orderService
      .retrieveReturn(id, { relations: ["items", "items.item", "order"] })
      .catch(() => null)

    if (!ret) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Return request '${id}' not found.`
      )
    }

    assertReturnTransition(ret, ["received"], "inspect")

    const { result, note } = req.validatedBody
    let restoredInventoryCount = 0

    if (result === "sellable" && !ret.metadata?.inspection?.inventory_restored) {
      restoredInventoryCount = await restoreSellableReturnInventory(req.scope, {
        ...ret,
        metadata: {
          ...(ret.metadata ?? {}),
          inspected_by: req.auth_context?.actor_id ?? null,
        },
      })
    }

    const updated = await orderService.updateReturns({
      id: ret.id,
      metadata: {
        ...(ret.metadata ?? {}),
        rma_status: "inspected",
        inspection: {
          result,
          note: note ?? null,
          inspected_at: new Date().toISOString(),
          inspected_by: req.auth_context?.actor_id ?? null,
          inventory_restored:
            result === "sellable" ||
            Boolean(ret.metadata?.inspection?.inventory_restored),
          restored_items_count: restoredInventoryCount,
        },
      },
    })

    const formatted = formatReturnRequest({
      ...updated,
      items: updated?.items ?? ret.items,
      order: updated?.order ?? ret.order,
    })
    return res.json({ return_request: formatted, return: formatted })
  })
}
