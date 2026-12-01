import { Context } from "@medusajs/framework/types"
import {
  BigNumber,
  MathBN,
  mikroOrmBaseRepositoryFactory,
} from "@medusajs/framework/utils"
import { SqlEntityManager } from "@medusajs/framework/mikro-orm/postgresql"
import { InventoryLevel } from "@models"

export interface LockedInventoryLevelRow {
  id: string
  inventory_item_id: string
  location_id: string
  stocked_quantity: number | string
  reserved_quantity: number | string
  raw_stocked_quantity?: Record<string, unknown> | null
  raw_reserved_quantity?: Record<string, unknown> | null
}

export class InventoryLevelRepository extends mikroOrmBaseRepositoryFactory(
  InventoryLevel
) {
  protected getKnexOrNull(context: Context = {}): any | null {
    const manager = super.getActiveManager<SqlEntityManager>(context) as any
    if (typeof manager?.getKnex === "function") {
      return manager.getKnex()
    }
    return null
  }

  async acquireAdvisoryTransactionLock(
    lockKey: string,
    context: Context = {}
  ): Promise<void> {
    const knex = this.getKnexOrNull(context)
    if (!knex) {
      return
    }
    await knex.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [lockKey])
  }

  async lockInventoryLevelsForUpdate(
    pairs: Array<{ inventory_item_id: string; location_id: string }>,
    context: Context = {}
  ): Promise<LockedInventoryLevelRow[] | null> {
    const knex = this.getKnexOrNull(context)
    if (!knex || pairs.length === 0) {
      return null
    }

    const deduped = Array.from(
      new Map(
        pairs.map((p) => [`${p.inventory_item_id}:${p.location_id}`, p])
      ).values()
    ).sort((a, b) => {
      const itemCmp = a.inventory_item_id.localeCompare(b.inventory_item_id)
      return itemCmp !== 0 ? itemCmp : a.location_id.localeCompare(b.location_id)
    })

    const rows = await knex({ il: "inventory_level" })
      .select(
        "id",
        "inventory_item_id",
        "location_id",
        "stocked_quantity",
        "reserved_quantity",
        "raw_stocked_quantity",
        "raw_reserved_quantity"
      )
      .whereNull("deleted_at")
      .andWhere((qb: any) => {
        for (const pair of deduped) {
          qb.orWhere({
            inventory_item_id: pair.inventory_item_id,
            location_id: pair.location_id,
          })
        }
      })
      .orderBy("inventory_item_id", "asc")
      .orderBy("location_id", "asc")
      .forUpdate()

    return rows as LockedInventoryLevelRow[]
  }

  async atomicIncrementReservedQuantity(
    inventoryItemId: string,
    locationId: string,
    delta: number,
    requiredAvailable: number,
    context: Context = {}
  ): Promise<LockedInventoryLevelRow | null> {
    const knex = this.getKnexOrNull(context)
    if (!knex) {
      return null
    }

    const numericDelta = Number(delta)
    const numericRequired = Number(requiredAvailable)
    if (!Number.isFinite(numericDelta) || numericDelta === 0) {
      return null
    }

    const bindings: unknown[] = [numericDelta, numericDelta, inventoryItemId, locationId]
    let predicate = ""
    if (Number.isFinite(numericRequired) && numericRequired > 0) {
      predicate = " AND (stocked_quantity - reserved_quantity) >= ?"
      bindings.push(numericRequired)
    }

    const result = await knex.raw(
      `UPDATE "inventory_level"
       SET "reserved_quantity" = "reserved_quantity" + ?,
           "raw_reserved_quantity" = jsonb_set(
             COALESCE("raw_reserved_quantity", '{"value":"0","precision":20}'::jsonb),
             '{value}',
             to_jsonb(("reserved_quantity" + ?)::text)
           ),
           "updated_at" = NOW()
       WHERE "inventory_item_id" = ?
         AND "location_id" = ?
         AND "deleted_at" IS NULL${predicate}
       RETURNING "id", "inventory_item_id", "location_id", "stocked_quantity", "reserved_quantity", "raw_stocked_quantity", "raw_reserved_quantity"`,
      bindings
    )

    const row = result?.rows?.[0]
    return row ? (row as LockedInventoryLevelRow) : null
  }

  async atomicDeductStockedQuantity(
    inventoryItemId: string,
    locationId: string,
    quantity: number,
    requiredAvailable: number,
    context: Context = {}
  ): Promise<{ row: LockedInventoryLevelRow; quantityBefore: number } | null> {
    const knex = this.getKnexOrNull(context)
    if (!knex) {
      return null
    }

    const qty = Number(quantity)
    const numericRequired = Number(requiredAvailable)
    if (!Number.isFinite(qty) || qty <= 0) {
      return null
    }

    const bindings: unknown[] = [qty, qty, inventoryItemId, locationId]
    let predicate = ""
    if (Number.isFinite(numericRequired) && numericRequired > 0) {
      predicate =
        " AND (stocked_quantity - reserved_quantity) >= ? AND stocked_quantity >= ?"
      bindings.push(numericRequired, numericRequired)
    }

    const result = await knex.raw(
      `UPDATE "inventory_level"
       SET "stocked_quantity" = "stocked_quantity" - ?,
           "raw_stocked_quantity" = jsonb_set(
             COALESCE("raw_stocked_quantity", '{"value":"0","precision":20}'::jsonb),
             '{value}',
             to_jsonb(("stocked_quantity" - ?)::text)
           ),
           "updated_at" = NOW()
       WHERE "inventory_item_id" = ?
         AND "location_id" = ?
         AND "deleted_at" IS NULL${predicate}
       RETURNING "id", "inventory_item_id", "location_id", "stocked_quantity", "reserved_quantity", "raw_stocked_quantity", "raw_reserved_quantity"`,
      bindings
    )

    const row = result?.rows?.[0] as LockedInventoryLevelRow | undefined
    if (!row) {
      return null
    }

    const quantityAfter = Number(row.stocked_quantity)
    return {
      row,
      quantityBefore: quantityAfter + qty,
    }
  }

  async getReservedQuantity(
    inventoryItemId: string,
    locationIds: string[],
    context: Context = {}
  ): Promise<BigNumber> {
    const manager = super.getActiveManager<SqlEntityManager>(context)

    const result = await manager
      .getKnex()({ il: "inventory_level" })
      .select("raw_reserved_quantity")
      .whereIn("location_id", locationIds)
      .andWhere("inventory_item_id", inventoryItemId)
      .andWhereRaw("deleted_at IS NULL")

    return new BigNumber(
      MathBN.sum(...result.map((r) => r.raw_reserved_quantity))
    )
  }

  async getAvailableQuantity(
    inventoryItemId: string,
    locationIds: string[],
    context: Context = {}
  ): Promise<BigNumber> {
    const knex = super.getActiveManager<SqlEntityManager>(context).getKnex()

    const result = await knex({
      il: "inventory_level",
    })
      .select("raw_stocked_quantity", "raw_reserved_quantity")
      .whereIn("location_id", locationIds)
      .andWhere("inventory_item_id", inventoryItemId)
      .andWhereRaw("deleted_at IS NULL")

    return new BigNumber(
      MathBN.sum(
        ...result.map((r) => {
          return MathBN.sub(r.raw_stocked_quantity, r.raw_reserved_quantity)
        })
      )
    )
  }

  async getStockedQuantity(
    inventoryItemId: string,
    locationIds: string[],
    context: Context = {}
  ): Promise<BigNumber> {
    const knex = super.getActiveManager<SqlEntityManager>(context).getKnex()

    const result = await knex({
      il: "inventory_level",
    })
      .select("raw_stocked_quantity")
      .whereIn("location_id", locationIds)
      .andWhere("inventory_item_id", inventoryItemId)
      .andWhereRaw("deleted_at IS NULL")

    return new BigNumber(
      MathBN.sum(...result.map((r) => r.raw_stocked_quantity))
    )
  }
}
