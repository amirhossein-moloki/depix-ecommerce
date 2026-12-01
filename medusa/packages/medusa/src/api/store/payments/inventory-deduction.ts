import { MedusaContainer } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"

const inFlightRestoreLocks = new Map<string, Promise<void>>()

async function withRestoreLock<T>(
  scope: MedusaContainer,
  lockKey: string,
  fn: () => Promise<T>
): Promise<T> {
  let lockingService: any = null
  try {
    lockingService = scope.resolve<any>(Modules.LOCKING)
  } catch {
    lockingService = null
  }

  const runLocal = async (): Promise<T> => {
    const prev = inFlightRestoreLocks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => undefined).then(() => gate)
    inFlightRestoreLocks.set(lockKey, tail)
    await prev.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (inFlightRestoreLocks.get(lockKey) === tail) {
        inFlightRestoreLocks.delete(lockKey)
      }
    }
  }

  if (typeof lockingService?.execute === "function") {
    return await lockingService.execute(lockKey, runLocal, { timeout: 15 })
  }
  return await runLocal()
}

function isInsufficientInventoryError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false
  }
  const anyErr = err as any
  return (
    anyErr.type === MedusaError.Types.CONFLICT ||
    anyErr.code === MedusaError.Codes.INSUFFICIENT_INVENTORY ||
    anyErr.code === "55P03" ||
    anyErr.code === "40P01" ||
    anyErr.code === "40001"
  )
}

function normalizePositiveIntQty(raw: unknown, contextLabel: string): number {
  const num = Number(raw ?? 0)
  if (!Number.isFinite(num) || num <= 0) {
    return 0
  }
  if (!Number.isInteger(num)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `مقدار سفارش (${num}) برای ${contextLabel} باید عدد صحیح باشد.`
    )
  }
  return num
}

async function resolveDefaultLocationId(
  remoteQuery: any
): Promise<string | undefined> {
  try {
    const storeQuery = remoteQueryObjectFromString({
      entryPoint: "store",
      fields: ["id", "default_location_id"],
    })
    const stores = await remoteQuery(storeQuery)
    return stores?.[0]?.default_location_id || undefined
  } catch {
    return undefined
  }
}

async function resolveTargetLevel(
  levels: any[],
  remoteQuery: any,
  state: { cachedDefaultLocationId?: string; resolvedDefaultLocation: boolean }
): Promise<any | null> {
  if (!Array.isArray(levels) || levels.length === 0) {
    return null
  }
  if (levels.length === 1) {
    return levels[0]
  }
  if (!state.resolvedDefaultLocation) {
    state.cachedDefaultLocationId = await resolveDefaultLocationId(remoteQuery)
    state.resolvedDefaultLocation = true
  }
  if (state.cachedDefaultLocationId) {
    return (
      levels.find((l: any) => l.location_id === state.cachedDefaultLocationId) ??
      levels[0]
    )
  }
  return levels[0]
}

/**
 * Verifies live inventory availability for all managed variants in a cart before
 * creating a payment session or completing a fallback order. Throws 409 Conflict
 * (`INSUFFICIENT_INVENTORY`) if available stock (`stocked_quantity - reserved_quantity`) is insufficient.
 */
export async function assertCartInventoryAvailable(
  scope: MedusaContainer,
  cart: any
): Promise<void> {
  const items = Array.isArray(cart?.items) ? cart.items : []
  if (items.length === 0) {
    return
  }

  let remoteQuery: any = null
  try {
    remoteQuery = scope.resolve<any>(ContainerRegistrationKeys.REMOTE_QUERY)
  } catch {
    remoteQuery = null
  }
  if (typeof remoteQuery !== "function") {
    return
  }

  const qtyByVariant = new Map<string, number>()
  for (const item of items) {
    const variantId = item?.variant_id
    const qty = normalizePositiveIntQty(item?.quantity, "بررسی موجودی")
    if (!variantId || qty <= 0) {
      continue
    }
    qtyByVariant.set(variantId, (qtyByVariant.get(variantId) ?? 0) + qty)
  }

  if (qtyByVariant.size === 0) {
    return
  }

  const locationState = {
    cachedDefaultLocationId: undefined as string | undefined,
    resolvedDefaultLocation: false,
  }

  for (const [variantId, requestedQty] of qtyByVariant.entries()) {
    const variantQuery = remoteQueryObjectFromString({
      entryPoint: "product_variant",
      variables: { filters: { id: variantId } },
      fields: [
        "id",
        "product_id",
        "manage_inventory",
        "allow_backorder",
        "inventory_items.inventory_item_id",
        "inventory_items.required_quantity",
      ],
    })
    const [variant] = await remoteQuery(variantQuery).catch(() => [])
    if (
      !variant ||
      variant.manage_inventory === false ||
      variant.allow_backorder === true
    ) {
      continue
    }

    const linkedItems = Array.isArray(variant.inventory_items)
      ? variant.inventory_items
      : []
    if (linkedItems.length === 0) {
      continue
    }

    for (const invLink of linkedItems) {
      const inventoryItemId =
        invLink?.inventory_item_id || invLink?.inventory?.id
      if (!inventoryItemId) {
        continue
      }

      const requiredMultiplier = Math.max(
        1,
        Math.floor(Number(invLink?.required_quantity ?? 1)) || 1
      )
      const totalRequiredForComponent = requestedQty * requiredMultiplier

      const invQuery = remoteQueryObjectFromString({
        entryPoint: "inventory_items",
        variables: { filters: { id: inventoryItemId } },
        fields: [
          "id",
          "location_levels.id",
          "location_levels.location_id",
          "location_levels.stocked_quantity",
          "location_levels.reserved_quantity",
        ],
      })
      const [invItem] = await remoteQuery(invQuery).catch(() => [])
      const levels = invItem?.location_levels ?? []
      const level = await resolveTargetLevel(levels, remoteQuery, locationState)
      if (!level) {
        throw new MedusaError(
          MedusaError.Types.CONFLICT,
          `موجودی انبار برای تنوع '${variantId}' یافت نشد.`,
          MedusaError.Codes.INSUFFICIENT_INVENTORY
        )
      }

      const stocked = Number(level.stocked_quantity ?? 0)
      const reserved = Number(level.reserved_quantity ?? 0)
      const available = stocked - reserved
      if (available < totalRequiredForComponent) {
        throw new MedusaError(
          MedusaError.Types.CONFLICT,
          `موجودی کالا برای ثبت سفارش کافی نیست (موجود: ${Math.max(0, available)}، درخواستی: ${totalRequiredForComponent}).`,
          MedusaError.Codes.INSUFFICIENT_INVENTORY
        )
      }
    }
  }
}

async function resolveOrderItems(
  scope: MedusaContainer,
  orderId: string,
  cartOrOrder?: any
): Promise<{
  items: Array<{
    id?: string
    cart_item_id?: string
    variant_id?: string
    product_id?: string
    quantity: number
  }>
  customerId?: string | null
}> {
  const cartItems = Array.isArray(cartOrOrder?.items) ? cartOrOrder.items : []
  let orderRecord: any = null

  try {
    const orderService = scope.resolve<any>(Modules.ORDER)
    if (orderService?.retrieveOrder) {
      orderRecord = await orderService
        .retrieveOrder(orderId, { relations: ["items"] })
        .catch(() => null)
    }
  } catch {
    orderRecord = null
  }

  const orderItems = Array.isArray(orderRecord?.items) ? orderRecord.items : []
  const sourceItems = orderItems.length > 0 ? orderItems : cartItems
  const usedCartItemIndices = new Set<number>()

  const mapped = sourceItems.map((item: any, idx: number) => {
    const explicitCartItemId =
      typeof item?.metadata?.cart_item_id === "string"
        ? item.metadata.cart_item_id
        : undefined
    let matchIdx = -1
    if (explicitCartItemId) {
      matchIdx = cartItems.findIndex(
        (ci: any, i: number) =>
          !usedCartItemIndices.has(i) && ci?.id === explicitCartItemId
      )
    }
    if (matchIdx === -1) {
      matchIdx = cartItems.findIndex(
        (ci: any, i: number) =>
          !usedCartItemIndices.has(i) &&
          ci?.variant_id &&
          ci.variant_id === item?.variant_id
      )
    }
    if (matchIdx !== -1) {
      usedCartItemIndices.add(matchIdx)
    } else if (
      orderItems.length === 0 &&
      idx < cartItems.length &&
      cartItems[idx]
    ) {
      matchIdx = idx
    }
    const matchingCartItem = matchIdx >= 0 ? cartItems[matchIdx] : undefined
    return {
      id: item?.id,
      cart_item_id: explicitCartItemId ?? matchingCartItem?.id,
      variant_id: item?.variant_id ?? matchingCartItem?.variant_id,
      product_id: item?.product_id ?? matchingCartItem?.product_id,
      quantity: normalizePositiveIntQty(item?.quantity, "کسر موجودی سفارش"),
    }
  })

  return {
    items: mapped,
    customerId: orderRecord?.customer_id ?? cartOrOrder?.customer_id ?? null,
  }
}

async function releaseLineItemReservations(
  inventoryService: any,
  lineItemIds: string[]
): Promise<void> {
  const uniqueIds = Array.from(new Set(lineItemIds.filter(Boolean)))
  if (uniqueIds.length === 0) {
    return
  }

  if (typeof inventoryService.deleteReservationItemsByLineItem === "function") {
    for (const lineItemId of uniqueIds) {
      await inventoryService
        .deleteReservationItemsByLineItem(lineItemId)
        .catch(() => undefined)
    }
    return
  }

  if (
    typeof inventoryService.listReservationItems === "function" &&
    typeof inventoryService.deleteReservationItems === "function"
  ) {
    const reservations = await inventoryService
      .listReservationItems({ line_item_id: uniqueIds })
      .catch(() => [])
    const reservationIds = (reservations ?? [])
      .map((r: any) => r?.id)
      .filter(Boolean)
    if (reservationIds.length > 0) {
      await inventoryService
        .deleteReservationItems(reservationIds)
        .catch(() => undefined)
    }
  }
}

/**
 * Deducts real stocked_quantity in the Inventory Module and logs an immutable
 * InventoryTransaction (type: "decrease", reason: "sale") for each line item of a completed order.
 * Idempotent per order_id.
 */
export async function deductInventoryForCompletedOrder(
  scope: MedusaContainer,
  orderId: string,
  cartOrOrder?: any
): Promise<void> {
  if (!orderId) {
    return
  }

  let inventoryService: any
  let remoteQuery: any
  try {
    inventoryService = scope.resolve<any>(Modules.INVENTORY)
    remoteQuery = scope.resolve<any>(ContainerRegistrationKeys.REMOTE_QUERY)
  } catch {
    return
  }

  if (
    (!inventoryService?.adjustInventory &&
      !inventoryService?.updateInventoryLevels) ||
    !inventoryService?.createInventoryTransaction ||
    typeof remoteQuery !== "function"
  ) {
    return
  }

  // Idempotency guard: skip if sale transactions already recorded for this order
  if (typeof inventoryService.listInventoryTransactions === "function") {
    const existingTx = await inventoryService
      .listInventoryTransactions(
        { reference_type: "order", reference_id: orderId, reason: "sale" },
        { take: 1 }
      )
      .catch(() => [])
    if (Array.isArray(existingTx) && existingTx.length > 0) {
      return
    }
  }

  const { items, customerId } = await resolveOrderItems(
    scope,
    orderId,
    cartOrOrder
  )
  if (items.length === 0) {
    return
  }

  let cachedDefaultLocationId: string | undefined
  let resolvedDefaultLocation = false
  const locationState = {
    cachedDefaultLocationId,
    resolvedDefaultLocation,
  }

  const resolvedEntries: Array<{
    inventory_item_id: string
    location_id: string
    inventory_level_id: string | null
    product_id: string | null
    variant_id: string
    quantity: number
    line_item_ids: string[]
    allow_backorder: boolean
    currentStocked: number
    currentReserved: number
  }> = []

  for (const item of items) {
    const variantId = item.variant_id
    const qty = item.quantity
    if (!variantId || qty <= 0) {
      continue
    }

    const variantQuery = remoteQueryObjectFromString({
      entryPoint: "product_variant",
      variables: { filters: { id: variantId } },
      fields: [
        "id",
        "product_id",
        "manage_inventory",
        "allow_backorder",
        "inventory_items.inventory_item_id",
        "inventory_items.required_quantity",
      ],
    })
    const [variant] = await remoteQuery(variantQuery)
    if (!variant || variant.manage_inventory === false) {
      continue
    }

    const linkedItems = Array.isArray(variant.inventory_items)
      ? variant.inventory_items
      : []
    if (linkedItems.length === 0) {
      continue
    }

    for (const invLink of linkedItems) {
      const inventoryItemId =
        invLink?.inventory_item_id || invLink?.inventory?.id
      if (!inventoryItemId) {
        continue
      }

      const requiredMultiplier = Math.max(
        1,
        Math.floor(Number(invLink?.required_quantity ?? 1)) || 1
      )
      const componentQty = qty * requiredMultiplier

      const invQuery = remoteQueryObjectFromString({
        entryPoint: "inventory_items",
        variables: { filters: { id: inventoryItemId } },
        fields: [
          "id",
          "location_levels.id",
          "location_levels.location_id",
          "location_levels.stocked_quantity",
          "location_levels.reserved_quantity",
        ],
      })
      const [invItem] = await remoteQuery(invQuery)
      const levels = invItem?.location_levels ?? []
      const level = await resolveTargetLevel(levels, remoteQuery, locationState)
      if (!level?.location_id) {
        if (!variant.allow_backorder) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `موجودی انبار برای تنوع '${variantId}' یافت نشد.`,
            MedusaError.Codes.INSUFFICIENT_INVENTORY
          )
        }
        continue
      }

      resolvedEntries.push({
        inventory_item_id: inventoryItemId,
        location_id: level.location_id,
        inventory_level_id: level.id ?? null,
        product_id: item.product_id ?? variant.product_id ?? null,
        variant_id: variantId,
        quantity: componentQty,
        line_item_ids: [item.id, item.cart_item_id].filter(Boolean) as string[],
        allow_backorder: variant.allow_backorder === true,
        currentStocked: Number(level.stocked_quantity ?? 0),
        currentReserved: Number(level.reserved_quantity ?? 0),
      })
    }
  }

  if (resolvedEntries.length === 0) {
    return
  }

  if (typeof inventoryService.atomicDeductInventory === "function") {
    await inventoryService.atomicDeductInventory({
      reference_type: "order",
      reference_id: orderId,
      reason: "sale",
      note: `Order ${orderId} completed`,
      created_by: customerId ?? "system",
      items: resolvedEntries.map((entry) => ({
        inventory_item_id: entry.inventory_item_id,
        location_id: entry.location_id,
        inventory_level_id: entry.inventory_level_id,
        product_id: entry.product_id,
        variant_id: entry.variant_id,
        quantity: entry.quantity,
        line_item_ids: entry.line_item_ids,
        allow_backorder: entry.allow_backorder,
      })),
    })
    return
  }

  // Fallback path for unit-test mocks that do not expose atomicDeductInventory:
  // verify aggregated availability per (inventory_item_id, location_id) before mutating.
  const requiredByLevel = new Map<string, number>()
  for (const entry of resolvedEntries) {
    if (entry.allow_backorder) continue
    const key = `${entry.inventory_item_id}:${entry.location_id}`
    requiredByLevel.set(key, (requiredByLevel.get(key) ?? 0) + entry.quantity)
  }

  let ownReservedByLevel = new Map<string, number>()
  const allLineItemIds = Array.from(
    new Set(resolvedEntries.flatMap((e) => e.line_item_ids))
  )
  if (
    allLineItemIds.length > 0 &&
    typeof inventoryService.listReservationItems === "function"
  ) {
    const ownReservations = await inventoryService
      .listReservationItems({ line_item_id: allLineItemIds })
      .catch(() => [])
    for (const r of ownReservations ?? []) {
      const key = `${r?.inventory_item_id}:${r?.location_id}`
      ownReservedByLevel.set(
        key,
        (ownReservedByLevel.get(key) ?? 0) + Number(r?.quantity ?? 0)
      )
    }
  }

  for (const entry of resolvedEntries) {
    if (entry.allow_backorder) continue
    const key = `${entry.inventory_item_id}:${entry.location_id}`
    const totalNeeded = requiredByLevel.get(key) ?? entry.quantity
    const ownReserved = ownReservedByLevel.get(key) ?? 0
    const effectiveReserved = Math.max(0, entry.currentReserved - ownReserved)
    const available = entry.currentStocked - effectiveReserved
    if (available < totalNeeded || entry.currentStocked < totalNeeded) {
      throw new MedusaError(
        MedusaError.Types.CONFLICT,
        `موجودی کالا برای ثبت سفارش کافی نیست (موجود: ${Math.max(0, available)}، درخواستی: ${totalNeeded}).`,
        MedusaError.Codes.INSUFFICIENT_INVENTORY
      )
    }
  }

  const runningStockedByLevel = new Map<string, number>()
  for (const entry of resolvedEntries) {
    const key = `${entry.inventory_item_id}:${entry.location_id}`
    if (!runningStockedByLevel.has(key)) {
      runningStockedByLevel.set(key, entry.currentStocked)
    }
  }

  for (const entry of resolvedEntries) {
    try {
      await releaseLineItemReservations(inventoryService, entry.line_item_ids)

      const key = `${entry.inventory_item_id}:${entry.location_id}`
      const currentStocked = runningStockedByLevel.get(key) ?? entry.currentStocked
      const resultingStock = currentStocked - entry.quantity
      runningStockedByLevel.set(key, resultingStock)

      if (typeof inventoryService.adjustInventory === "function") {
        await inventoryService.adjustInventory(
          entry.inventory_item_id,
          entry.location_id,
          -entry.quantity
        )
      } else {
        await inventoryService.updateInventoryLevels([
          {
            inventory_item_id: entry.inventory_item_id,
            location_id: entry.location_id,
            stocked_quantity: resultingStock,
          },
        ])
      }

      await inventoryService.createInventoryTransaction({
        inventory_item_id: entry.inventory_item_id,
        inventory_level_id: entry.inventory_level_id,
        product_id: entry.product_id,
        variant_id: entry.variant_id,
        location_id: entry.location_id,
        quantity_before: currentStocked,
        quantity_change: -entry.quantity,
        quantity_after: resultingStock,
        type: "decrease",
        reason: "sale",
        note: `Order ${orderId} completed`,
        reference_type: "order",
        reference_id: orderId,
        created_by: customerId ?? "system",
      })
    } catch (err) {
      if (isInsufficientInventoryError(err)) {
        throw err
      }
      // Never block order completion if an unexpected audit log failure occurs
    }
  }
}

/**
 * Restores stocked_quantity and logs InventoryTransaction (type: "increase", reason: "cancellation")
 * for any inventory previously deducted for the canceled order. Idempotent per order_id.
 */
export async function restoreInventoryForCanceledOrder(
  scope: MedusaContainer,
  orderId: string,
  actorId?: string | null
): Promise<void> {
  if (!orderId) {
    return
  }

  let inventoryService: any
  let remoteQuery: any
  try {
    inventoryService = scope.resolve<any>(Modules.INVENTORY)
    remoteQuery = scope.resolve<any>(ContainerRegistrationKeys.REMOTE_QUERY)
  } catch {
    return
  }

  if (
    typeof inventoryService?.listInventoryTransactions !== "function" ||
    !inventoryService?.createInventoryTransaction
  ) {
    return
  }

  await withRestoreLock(scope, `inventory:restore:${orderId}`, async () => {
    if (typeof inventoryService.atomicRestoreInventory === "function") {
      await inventoryService.atomicRestoreInventory({
        reference_type: "order",
        reference_id: orderId,
        source_sale_reference_id: orderId,
        reason: "cancellation",
        note: `Order ${orderId} canceled`,
        created_by: actorId ?? "system",
      })
      return
    }

    // Fallback for unit-test mocks without atomicRestoreInventory
    const existingCancelTx = await inventoryService
      .listInventoryTransactions(
        {
          reference_type: "order",
          reference_id: orderId,
          reason: "cancellation",
        },
        { take: 1 }
      )
      .catch(() => [])
    if (Array.isArray(existingCancelTx) && existingCancelTx.length > 0) {
      return
    }

    const saleTransactions = await inventoryService
      .listInventoryTransactions({
        reference_type: "order",
        reference_id: orderId,
        reason: "sale",
      })
      .catch(() => [])

    if (!Array.isArray(saleTransactions) || saleTransactions.length === 0) {
      return
    }

    for (const tx of saleTransactions) {
      const restoreQty = Math.abs(Number(tx?.quantity_change ?? 0))
      const inventoryItemId = tx?.inventory_item_id
      const locationId = tx?.location_id
      if (!inventoryItemId || !locationId || restoreQty <= 0) {
        continue
      }

      try {
        let currentStocked = Number(tx?.quantity_after ?? 0)
        let levelId = tx?.inventory_level_id ?? null

        if (typeof remoteQuery === "function") {
          const invQuery = remoteQueryObjectFromString({
            entryPoint: "inventory_items",
            variables: { filters: { id: inventoryItemId } },
            fields: [
              "id",
              "location_levels.id",
              "location_levels.location_id",
              "location_levels.stocked_quantity",
            ],
          })
          const [invItem] = await remoteQuery(invQuery).catch(() => [])
          const level = (invItem?.location_levels ?? []).find(
            (l: any) => l.location_id === locationId
          )
          if (level) {
            currentStocked = Number(level.stocked_quantity ?? 0)
            levelId = level.id ?? levelId
          }
        }

        const resultingStock = currentStocked + restoreQty

        if (typeof inventoryService.adjustInventory === "function") {
          await inventoryService.adjustInventory(
            inventoryItemId,
            locationId,
            restoreQty
          )
        } else if (typeof inventoryService.updateInventoryLevels === "function") {
          await inventoryService.updateInventoryLevels([
            {
              inventory_item_id: inventoryItemId,
              location_id: locationId,
              stocked_quantity: resultingStock,
            },
          ])
        }

        await inventoryService.createInventoryTransaction({
          inventory_item_id: inventoryItemId,
          inventory_level_id: levelId,
          product_id: tx.product_id ?? null,
          variant_id: tx.variant_id ?? null,
          location_id: locationId,
          quantity_before: currentStocked,
          quantity_change: restoreQty,
          quantity_after: resultingStock,
          type: "increase",
          reason: "cancellation",
          note: `Order ${orderId} canceled`,
          reference_type: "order",
          reference_id: orderId,
          created_by: actorId ?? "system",
        })
      } catch {
        // Never block order cancellation if restoring one level fails
      }
    }
  })
}
