import { MedusaContainer } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"

export interface AdjustVariantInventoryInput {
  product_id?: string
  variant_id?: string
  quantity?: number
  delta?: number
  reason?: string
  location_id?: string
  note?: string
  reference_type?: string
  reference_id?: string
  actor_id?: string
  recordTransactionIfUnchanged?: boolean
}

export interface AdjustVariantInventoryResult {
  success: true
  product_id: string
  variant_id: string
  location_id: string
  quantity_before: number
  quantity_change: number
  quantity_after: number
  inventory_quantity: number
  inventory_level_id: string | null
  transaction: any
}

/**
 * Sets or adjusts real inventory stock for a product variant in the Inventory Module,
 * auto-provisioning missing inventory items or location levels when needed,
 * and records an InventoryTransaction audit entry.
 */
export async function adjustVariantInventory(
  scope: MedusaContainer,
  input: AdjustVariantInventoryInput
): Promise<AdjustVariantInventoryResult> {
  const {
    product_id,
    variant_id,
    quantity,
    delta,
    reason,
    location_id,
    note,
    reference_type,
    reference_id,
    actor_id,
    recordTransactionIfUnchanged = true,
  } = input

  if (!variant_id || typeof variant_id !== "string") {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "variant_id is required"
    )
  }

  const hasQuantity = quantity !== undefined && quantity !== null
  const hasDelta = delta !== undefined && delta !== null

  if (!hasQuantity && !hasDelta) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Either quantity or delta must be provided"
    )
  }

  if (
    hasQuantity &&
    (typeof quantity !== "number" ||
      !Number.isFinite(quantity) ||
      !Number.isInteger(quantity) ||
      quantity < 0)
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "quantity must be a non-negative integer"
    )
  }

  if (
    hasDelta &&
    (typeof delta !== "number" ||
      !Number.isFinite(delta) ||
      !Number.isInteger(delta))
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "delta must be an integer"
    )
  }

  const normalizedReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim()
      : "manual_adjustment"

  const remoteQuery = scope.resolve(ContainerRegistrationKeys.REMOTE_QUERY)
  const inventoryService = scope.resolve<any>(Modules.INVENTORY)

  const variantQuery = remoteQueryObjectFromString({
    entryPoint: "product_variant",
    variables: { filters: { id: variant_id } },
    fields: [
      "id",
      "title",
      "sku",
      "product_id",
      "manage_inventory",
      "inventory_items.inventory_item_id",
    ],
  })

  const [variant] = await remoteQuery(variantQuery)

  if (!variant) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Variant with id ${variant_id} not found`
    )
  }

  const resolvedProductId = product_id || variant.product_id
  if (product_id && variant.product_id && variant.product_id !== product_id) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Variant ${variant_id} does not belong to product ${product_id}`
    )
  }

  if (variant.manage_inventory === false) {
    try {
      const productService = scope.resolve<any>(Modules.PRODUCT)
      await productService?.updateProductVariants?.(variant.id, {
        manage_inventory: true,
      })
    } catch {
      // Product service may be absent in isolated unit test scopes
    }
  }

  let inventoryItemId: string | undefined =
    variant.inventory_items?.[0]?.inventory_item_id ||
    variant.inventory_items?.[0]?.inventory?.id

  // Auto-provision an inventory item and link it if the variant doesn't have one yet
  if (!inventoryItemId) {
    if (typeof inventoryService.createInventoryItems === "function") {
      const createdItem = await inventoryService.createInventoryItems({
        sku: variant.sku || variant.id,
        title: variant.title || variant.id,
      })
      const itemRecord = Array.isArray(createdItem)
        ? createdItem[0]
        : createdItem
      inventoryItemId = itemRecord?.id

      if (inventoryItemId) {
        try {
          const link = scope.resolve<any>(ContainerRegistrationKeys.LINK)
          await link?.create?.({
            [Modules.PRODUCT]: { variant_id: variant.id },
            [Modules.INVENTORY]: { inventory_item_id: inventoryItemId },
          })
        } catch {
          // Link creation may be unavailable in isolated unit test scopes
        }
      }
    }

    if (!inventoryItemId) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Variant ${variant.id} does not have an associated inventory item`
      )
    }
  }

  const invQuery = remoteQueryObjectFromString({
    entryPoint: "inventory_items",
    variables: { filters: { id: inventoryItemId } },
    fields: [
      "id",
      "location_levels.id",
      "location_levels.location_id",
      "location_levels.stocked_quantity",
      "location_levels.reserved_quantity",
      "location_levels.available_quantity",
    ],
  })

  const [invItem] = await remoteQuery(invQuery)
  const locationLevels = invItem?.location_levels || []

  let level: any = location_id
    ? locationLevels.find((l: any) => l.location_id === location_id)
    : locationLevels[0]

  let targetLocationId = location_id || level?.location_id

  if (!targetLocationId) {
    const stockLocQuery = remoteQueryObjectFromString({
      entryPoint: "stock_locations",
      fields: ["id", "name"],
    })
    const stockLocs = await remoteQuery(stockLocQuery)
    if (!stockLocs || stockLocs.length === 0) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "No stock locations configured in system"
      )
    }
    targetLocationId = stockLocs[0].id
  }

  if (!level) {
    const createdLevel = await inventoryService.createInventoryLevels({
      inventory_item_id: inventoryItemId,
      location_id: targetLocationId,
      stocked_quantity: 0,
    })
    level = Array.isArray(createdLevel) ? createdLevel[0] : createdLevel
  }

  const currentStocked = Number(level?.stocked_quantity || 0)
  const resultingStock = hasQuantity
    ? Number(quantity)
    : currentStocked + Number(delta)
  const changeValue = resultingStock - currentStocked

  if (resultingStock < 0) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `Stock adjustment would result in negative inventory (${resultingStock}). Current stock: ${currentStocked}.`
    )
  }

  if (changeValue === 0 && !recordTransactionIfUnchanged) {
    return {
      success: true,
      product_id: resolvedProductId,
      variant_id: variant.id,
      location_id: targetLocationId,
      quantity_before: currentStocked,
      quantity_change: 0,
      quantity_after: resultingStock,
      inventory_quantity: resultingStock,
      inventory_level_id: level?.id ?? null,
      transaction: null,
    }
  }

  let finalBefore = currentStocked
  let finalAfter = resultingStock

  if (!hasQuantity && typeof inventoryService.adjustInventory === "function") {
    const adjustedLevel = await inventoryService.adjustInventory(
      inventoryItemId,
      targetLocationId,
      Number(delta)
    )
    if (adjustedLevel && adjustedLevel.stocked_quantity !== undefined) {
      finalAfter = Number(adjustedLevel.stocked_quantity)
      finalBefore = finalAfter - changeValue
      if (finalAfter < 0) {
        // Compensate if concurrent order reduced stock below zero before this adjustment
        await inventoryService.adjustInventory(
          inventoryItemId,
          targetLocationId,
          -Number(delta)
        )
        throw new MedusaError(
          MedusaError.Types.CONFLICT,
          `Stock adjustment would result in negative inventory (${finalAfter}).`
        )
      }
    }
  } else {
    await inventoryService.updateInventoryLevels([
      {
        inventory_item_id: inventoryItemId,
        location_id: targetLocationId,
        stocked_quantity: resultingStock,
      },
    ])
  }

  const resolvedActorId = actor_id || "admin"
  const txType = changeValue >= 0 ? "increase" : "decrease"

  const transaction = await inventoryService.createInventoryTransaction({
    inventory_item_id: inventoryItemId,
    inventory_level_id: level?.id ?? null,
    product_id: resolvedProductId,
    variant_id: variant.id,
    location_id: targetLocationId,
    quantity_before: finalBefore,
    quantity_change: changeValue,
    quantity_after: finalAfter,
    type: txType,
    reason: normalizedReason,
    note:
      note ?? (normalizedReason !== "manual_adjustment" ? normalizedReason : null),
    reference_type: reference_type || "manual",
    reference_id: reference_id || null,
    created_by: resolvedActorId,
  })

  return {
    success: true,
    product_id: resolvedProductId,
    variant_id: variant.id,
    location_id: targetLocationId,
    quantity_before: finalBefore,
    quantity_change: changeValue,
    quantity_after: finalAfter,
    inventory_quantity: finalAfter,
    inventory_level_id: level?.id ?? null,
    transaction,
  }
}
