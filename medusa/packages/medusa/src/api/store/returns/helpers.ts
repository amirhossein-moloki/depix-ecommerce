import { MedusaContainer } from "@medusajs/framework/types"
import { MedusaError, Modules } from "@medusajs/framework/utils"

const returnMutationLocks = new Map<string, Promise<unknown>>()

export async function withReturnLock<T>(
  lockKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = returnMutationLocks.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate, () => gate)
  returnMutationLocks.set(lockKey, tail)
  try {
    await prev.catch(() => undefined)
    return await fn()
  } finally {
    release()
    if (returnMutationLocks.get(lockKey) === tail) {
      returnMutationLocks.delete(lockKey)
    }
  }
}

export const formatReturnRequest = (ret: any) => {
  if (!ret) {
    return ret
  }

  const metadata = ret.metadata ?? {}
  return {
    ...ret,
    items: Array.isArray(ret.items) ? ret.items : [],
    status: metadata.rma_status || ret.status || "requested",
    medusa_status: ret.status,
    reason: metadata.reason ?? null,
    description: metadata.description ?? null,
    evidence_urls: Array.isArray(metadata.evidence_urls)
      ? metadata.evidence_urls
      : [],
    shipment: metadata.shipment ?? null,
    admin_note: metadata.admin_note ?? null,
    reject_reason: metadata.reject_reason ?? null,
    inspection: metadata.inspection ?? null,
    refund: metadata.refund ?? null,
    customer_id: metadata.customer_id ?? ret.order?.customer_id ?? null,
  }
}

/**
 * Enforces valid RMA status transitions so admin/store actions cannot skip steps
 * or re-trigger finalized transitions.
 */
export function assertReturnTransition(
  ret: any,
  allowedFrom: string[],
  targetAction: string
): void {
  const currentStatus =
    ret?.metadata?.rma_status || ret?.status || "requested"
  if (!allowedFrom.includes(currentStatus)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Cannot ${targetAction} return request in status '${currentStatus}'. Allowed from: ${allowedFrom.join(", ")}.`
    )
  }
}

export const restoreSellableReturnInventory = async (
  scope: MedusaContainer,
  ret: any
): Promise<number> => {
  const items = ret?.items ?? []
  if (!items.length) {
    return 0
  }

  let query: any = null
  let inventoryService: any = null
  try {
    query = scope.resolve<any>("query")
    inventoryService = scope.resolve<any>(Modules.INVENTORY)
  } catch {
    return 0
  }
  if (!query?.graph || !inventoryService) {
    return 0
  }

  let orderItems: any[] = Array.isArray(ret?.order?.items)
    ? ret.order.items
    : []
  if (!orderItems.length && ret?.order_id) {
    try {
      const orderService = scope.resolve<any>(Modules.ORDER)
      const order = await orderService
        ?.retrieveOrder?.(ret.order_id, { relations: ["items"] })
        .catch(() => null)
      if (Array.isArray(order?.items)) {
        orderItems = order.items
      }
    } catch {
      // Ignore if order service unavailable
    }
  }

  let defaultLocationId = ret.location_id as string | undefined
  if (!defaultLocationId) {
    try {
      const stockLocationService = scope.resolve<any>(Modules.STOCK_LOCATION)
      const locations = await stockLocationService.listStockLocations(
        {},
        { take: 1 }
      )
      defaultLocationId = locations?.[0]?.id
    } catch {
      defaultLocationId = undefined
    }
  }

  const atomicItems: Array<{
    inventory_item_id: string
    location_id: string
    product_id: string | null
    variant_id: string
    quantity: number
    note?: string
  }> = []

  for (const item of items) {
    const qty = Number(item?.quantity)
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `Invalid return item quantity for restock: ${item?.quantity}`
      )
    }
    const lineItemId = item?.item_id || item?.item?.id
    const orderLineItem = lineItemId
      ? orderItems.find((oi: any) => oi?.id === lineItemId)
      : undefined
    const variantId =
      item?.item?.variant_id || item?.variant_id || orderLineItem?.variant_id
    if (!variantId) {
      continue
    }

    const { data: variants } = await query.graph({
      entity: "product_variant",
      fields: ["id", "product_id", "inventory_items.inventory_item_id"],
      filters: { id: variantId },
    })

    const invItems = variants?.[0]?.inventory_items ?? []
    for (const link of invItems) {
      if (!link?.inventory_item_id) {
        continue
      }

      let targetLocationId = defaultLocationId
      if (typeof inventoryService.listInventoryLevels === "function") {
        const levels = await inventoryService.listInventoryLevels({
          inventory_item_id: link.inventory_item_id,
        })
        if (Array.isArray(levels) && levels.length > 0) {
          const preferred = targetLocationId
            ? levels.find((lvl: any) => lvl.location_id === targetLocationId)
            : null
          targetLocationId = (preferred ?? levels[0]).location_id
        }
      }

      if (!targetLocationId) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `No inventory stock location found for inventory item '${link.inventory_item_id}'.`
        )
      }

      atomicItems.push({
        inventory_item_id: link.inventory_item_id,
        location_id: targetLocationId,
        product_id:
          variants?.[0]?.product_id ??
          item?.item?.product_id ??
          orderLineItem?.product_id ??
          null,
        variant_id: variantId,
        quantity: qty,
      })
    }
  }

  if (atomicItems.length === 0) {
    return 0
  }

  if (typeof inventoryService.atomicRestoreInventory === "function") {
    const result = await inventoryService.atomicRestoreInventory({
      reference_type: "return",
      reference_id: String(ret?.id || ""),
      reason: "return",
      note: ret?.id ? `Return ${ret.id} restocked` : "Return restocked",
      created_by: ret?.metadata?.inspected_by ?? "admin",
      items: atomicItems,
    })
    if (result?.already_restored) {
      return 0
    }
    return atomicItems.length
  }

  let restoredItems = 0
  for (const restoreItem of atomicItems) {
    if (
      ret?.id &&
      typeof inventoryService.listInventoryTransactions === "function"
    ) {
      const existingTxs = await inventoryService.listInventoryTransactions({
        reference_type: "return",
        reference_id: ret.id,
        inventory_item_id: restoreItem.inventory_item_id,
      })
      if (Array.isArray(existingTxs) && existingTxs.length > 0) {
        continue
      }
    }

    const updatedLevel = await inventoryService.adjustInventory(
      restoreItem.inventory_item_id,
      restoreItem.location_id,
      restoreItem.quantity
    )
    if (typeof inventoryService.createInventoryTransaction === "function") {
      const quantityAfter = Number(
        updatedLevel?.stocked_quantity ?? restoreItem.quantity
      )
      const quantityBefore = Math.max(0, quantityAfter - restoreItem.quantity)
      await inventoryService.createInventoryTransaction({
        inventory_item_id: restoreItem.inventory_item_id,
        inventory_level_id: updatedLevel?.id ?? null,
        product_id: restoreItem.product_id,
        variant_id: restoreItem.variant_id,
        location_id: restoreItem.location_id,
        quantity_before: quantityBefore,
        quantity_change: restoreItem.quantity,
        quantity_after: quantityAfter,
        type: "increase",
        reason: "return",
        note: ret?.id ? `Return ${ret.id} restocked` : "Return restocked",
        reference_type: "return",
        reference_id: ret?.id ?? null,
        created_by: ret?.metadata?.inspected_by ?? "admin",
      })
    }
    restoredItems++
  }

  return restoredItems
}
