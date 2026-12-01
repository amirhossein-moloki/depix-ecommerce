import {
  BigNumberInput,
  Context,
  DAL,
  IInventoryService,
  InferEntityType,
  InternalModuleDeclaration,
  InventoryTypes,
  ModuleJoinerConfig,
  ModulesSdkTypes,
  ReservationItemDTO,
  RestoreReturn,
  SoftDeleteReturn,
} from "@medusajs/framework/types"
import {
  arrayDifference,
  BigNumber,
  EmitEvents,
  InjectManager,
  InjectTransactionManager,
  isDefined,
  isString,
  MathBN,
  MedusaContext,
  MedusaError,
  MedusaService,
  partitionArray,
} from "@medusajs/framework/utils"
import { InventoryItem, InventoryLevel, ReservationItem, InventoryTransaction } from "@models"
import { joinerConfig } from "../joiner-config"
import { applyEntityHooks } from "../utils/apply-decorators"
import InventoryLevelService from "./inventory-level"

type InjectedDependencies = {
  baseRepository: DAL.RepositoryService
  inventoryItemService: ModulesSdkTypes.IMedusaInternalService<any>
  inventoryLevelService: InventoryLevelService
  reservationItemService: ModulesSdkTypes.IMedusaInternalService<any>
  inventoryTransactionService: ModulesSdkTypes.IMedusaInternalService<any>
}

type InventoryItemCheckLevel = {
  id?: string
  location_id: string
  inventory_item_id: string
  quantity?: BigNumberInput
  allow_backorder?: boolean
}

export type CreateInventoryTransactionInput = {
  inventory_item_id: string
  inventory_level_id?: string | null
  product_id?: string | null
  variant_id?: string | null
  location_id?: string | null
  quantity_before: number
  quantity_change: number
  quantity_after: number
  type: "increase" | "decrease" | string
  reason:
    | "initial_stock"
    | "purchase"
    | "sale"
    | "cancellation"
    | "return"
    | "damaged"
    | "manual_adjustment"
    | "inventory_count"
    | string
  note?: string | null
  reference_type?: string | null
  reference_id?: string | null
  created_by?: string | null
  metadata?: Record<string, unknown> | null
}

export type AtomicDeductInventoryItemInput = {
  inventory_item_id: string
  location_id: string
  inventory_level_id?: string | null
  product_id?: string | null
  variant_id?: string | null
  quantity: number
  line_item_ids?: string[]
  allow_backorder?: boolean
  note?: string | null
}

export type AtomicDeductInventoryInput = {
  reference_type: string
  reference_id: string
  reason?: string
  note?: string | null
  created_by?: string | null
  items: AtomicDeductInventoryItemInput[]
}

export type AtomicRestoreInventoryItemInput = {
  inventory_item_id: string
  location_id: string
  inventory_level_id?: string | null
  product_id?: string | null
  variant_id?: string | null
  quantity: number
  note?: string | null
  reference_id?: string | null
}

export type AtomicRestoreInventoryInput = {
  reference_type: string
  reference_id: string
  source_sale_reference_id?: string
  reason?: string
  note?: string | null
  created_by?: string | null
  items?: AtomicRestoreInventoryItemInput[]
}

applyEntityHooks()

export default class InventoryModuleService
  extends MedusaService<{
    InventoryItem: {
      dto: InventoryTypes.InventoryItemDTO
    }
    InventoryLevel: {
      dto: InventoryTypes.InventoryLevelDTO
    }
    ReservationItem: {
      dto: InventoryTypes.ReservationItemDTO
    }
    InventoryTransaction: {
      dto: any
    }
  }>({
    InventoryItem,
    InventoryLevel,
    ReservationItem,
    InventoryTransaction,
  })
  implements IInventoryService
{
  protected baseRepository_: DAL.RepositoryService

  protected readonly inventoryItemService_: ModulesSdkTypes.IMedusaInternalService<
    typeof InventoryItem
  >
  protected readonly reservationItemService_: ModulesSdkTypes.IMedusaInternalService<
    typeof ReservationItem
  >
  protected readonly inventoryLevelService_: InventoryLevelService
  protected readonly inventoryTransactionService_: ModulesSdkTypes.IMedusaInternalService<
    typeof InventoryTransaction
  >

  constructor(
    {
      baseRepository,
      inventoryItemService,
      inventoryLevelService,
      reservationItemService,
      inventoryTransactionService,
    }: InjectedDependencies,
    protected readonly moduleDeclaration?: InternalModuleDeclaration
  ) {
    // @ts-ignore
    // eslint-disable-next-line prefer-rest-params
    super(...arguments)

    this.baseRepository_ = baseRepository
    this.inventoryItemService_ = inventoryItemService
    this.inventoryLevelService_ = inventoryLevelService
    this.reservationItemService_ = reservationItemService
    this.inventoryTransactionService_ = inventoryTransactionService
  }

  __joinerConfig(): ModuleJoinerConfig {
    return joinerConfig
  }

  private hasKnexTransaction(context: Context = {}): boolean {
    return Boolean(
      typeof (context?.transactionManager as any)?.getTransactionContext ===
        "function" &&
        (context?.transactionManager as any).getTransactionContext()
    )
  }

  private async ensureInventoryLevels(
    data: InventoryItemCheckLevel[],
    options?: {
      validateQuantityAtLocation?: boolean
    },
    context?: Context
  ): Promise<InventoryTypes.InventoryLevelDTO[]> {
    options ??= {}
    const validateQuantityAtLocation =
      options.validateQuantityAtLocation ?? false

    const data_ = data.map((dt: any) => ({
      id: dt.id,
      location_id: dt.location_id,
      inventory_item_id: dt.inventory_item_id,
    })) as InventoryItemCheckLevel[]

    const [idData, itemLocationData] = partitionArray(
      data_,
      ({ id }) => !!id
    ) as [
      { id: string }[],
      { location_id: string; inventory_item_id: string }[]
    ]

    let lockedRowsMap: Map<string, any> | null = null
    if (
      validateQuantityAtLocation &&
      this.hasKnexTransaction(context) &&
      itemLocationData.length > 0
    ) {
      const lockedRows =
        await this.inventoryLevelService_.lockInventoryLevelsForUpdate(
          itemLocationData,
          context
        )
      if (Array.isArray(lockedRows)) {
        lockedRowsMap = new Map(
          lockedRows.map((r) => [`${r.inventory_item_id}:${r.location_id}`, r])
        )
      }
    }

    const inventoryLevels = await this.inventoryLevelService_.list(
      {
        $or: [
          { id: idData.filter(({ id }) => !!id).map((e) => e.id) },
          ...itemLocationData,
        ],
      },
      {},
      context
    )

    const inventoryLevelIdMap: Map<string, InventoryTypes.InventoryLevelDTO> =
      new Map(inventoryLevels.map((level) => [level.id, level]))

    const inventoryLevelItemLocationMap: Map<
      string,
      Map<string, InventoryTypes.InventoryLevelDTO>
    > = inventoryLevels.reduce((acc, curr) => {
      const inventoryLevelMap = acc.get(curr.inventory_item_id) ?? new Map()
      inventoryLevelMap.set(curr.location_id, curr)
      acc.set(curr.inventory_item_id, inventoryLevelMap)
      return acc
    }, new Map())

    const missing = data.filter((item) => {
      if (item.id) {
        return !inventoryLevelIdMap.has(item.id!)
      }

      return !inventoryLevelItemLocationMap
        .get(item.inventory_item_id)
        ?.has(item.location_id)
    })

    if (missing.length) {
      const error = missing
        .map((missing) => {
          if ("id" in missing) {
            return `Inventory level with id ${missing.id} does not exist`
          }
          return `Item ${missing.inventory_item_id} is not stocked at location ${missing.location_id}`
        })
        .join(", ")

      throw new MedusaError(MedusaError.Types.NOT_FOUND, error)
    }

    if (validateQuantityAtLocation) {
      const aggregatedRequirements = new Map<
        string,
        {
          inventory_item_id: string
          location_id: string
          level: InventoryTypes.InventoryLevelDTO
          quantity: BigNumberInput
        }
      >()

      for (const item of data) {
        if (!!item.allow_backorder) {
          continue
        }

        const level = item.id
          ? inventoryLevelIdMap.get(item.id)!
          : inventoryLevelItemLocationMap
              .get(item.inventory_item_id)!
              .get(item.location_id)!

        const key = level.id || `${item.inventory_item_id}:${item.location_id}`
        const existing = aggregatedRequirements.get(key)
        const itemQty = item.quantity ?? 0
        if (existing) {
          existing.quantity = MathBN.add(existing.quantity, itemQty)
        } else {
          aggregatedRequirements.set(key, {
            inventory_item_id: item.inventory_item_id ?? level.inventory_item_id,
            location_id: item.location_id ?? level.location_id,
            level,
            quantity: itemQty,
          })
        }
      }

      for (const reqEntry of aggregatedRequirements.values()) {
        const lockedRow = lockedRowsMap?.get(
          `${reqEntry.inventory_item_id}:${reqEntry.location_id}`
        )
        const liveAvailable = lockedRow
          ? Number(lockedRow.stocked_quantity ?? 0) -
            Number(lockedRow.reserved_quantity ?? 0)
          : reqEntry.level.available_quantity
        if (MathBN.lt(liveAvailable, reqEntry.quantity)) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Not enough stock available for item ${reqEntry.inventory_item_id} at location ${reqEntry.location_id}`,
            MedusaError.Codes.INSUFFICIENT_INVENTORY
          )
        }
      }
    }

    return inventoryLevels
  }

  // reserved_quantity should solely be handled through creating & updating reservation items
  // We sanitize the inputs here to prevent that from being used to update it
  private sanitizeInventoryLevelInput<TDTO = unknown>(
    input: (TDTO & {
      reserved_quantity?: BigNumberInput
    })[]
  ): TDTO[] {
    return input.map((input) => {
      const { reserved_quantity, ...validInput } = input

      return validInput as TDTO
    })
  }

  private sanitizeInventoryItemInput<TDTO = unknown>(
    input: (TDTO & {
      location_levels?: object[]
    })[]
  ): TDTO[] {
    return input.map((input) => {
      const { location_levels, ...validInput } = input

      return validInput as TDTO
    })
  }

  @InjectManager()
  @EmitEvents()
  async createInventoryTransaction(
    input: CreateInventoryTransactionInput | CreateInventoryTransactionInput[],
    @MedusaContext() context: Context = {}
  ): Promise<any> {
    const toCreate = Array.isArray(input) ? input : [input]
    const created = await this.createInventoryTransaction_(toCreate, context)
    const serialized = await this.baseRepository_.serialize(created)
    return Array.isArray(input) ? serialized : serialized[0]
  }

  @InjectTransactionManager()
  async createInventoryTransaction_(
    input: CreateInventoryTransactionInput[],
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof InventoryTransaction>[]> {
    return await this.inventoryTransactionService_.create(input, context)
  }

  // @ts-expect-error
  async createReservationItems(
    input: InventoryTypes.CreateReservationItemInput[],
    context?: Context
  ): Promise<InventoryTypes.ReservationItemDTO[]>
  // @ts-expect-error
  async createReservationItems(
    input: InventoryTypes.CreateReservationItemInput,
    context?: Context
  ): Promise<InventoryTypes.ReservationItemDTO>

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async createReservationItems(
    input:
      | InventoryTypes.CreateReservationItemInput[]
      | InventoryTypes.CreateReservationItemInput,
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.ReservationItemDTO[] | InventoryTypes.ReservationItemDTO
  > {
    const toCreate = Array.isArray(input) ? input : [input]
    const created = await this.createReservationItems_(toCreate, context)

    const serializedReservations = await this.baseRepository_.serialize<
      InventoryTypes.ReservationItemDTO[] | InventoryTypes.ReservationItemDTO
    >(created)

    return Array.isArray(input)
      ? serializedReservations
      : serializedReservations[0]
  }

  @InjectTransactionManager()
  async createReservationItems_(
    input: InventoryTypes.CreateReservationItemInput[],
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof ReservationItem>[]> {
    const inventoryLevels = await this.ensureInventoryLevels(
      input.map(
        ({ location_id, inventory_item_id, quantity, allow_backorder }) => ({
          location_id,
          inventory_item_id,
          quantity,
          allow_backorder,
        })
      ),
      {
        validateQuantityAtLocation: true,
      },
      context
    )

    const created = await this.reservationItemService_.create(input, context)

    const adjustments: Map<
      string,
      Map<string, { total: number; requiredAvailable: number }>
    > = input.reduce((acc, curr) => {
      const locationMap = acc.get(curr.inventory_item_id) ?? new Map()

      const entry = locationMap.get(curr.location_id) ?? {
        total: 0,
        requiredAvailable: 0,
      }
      entry.total = MathBN.add(entry.total, curr.quantity)
      if (!curr.allow_backorder) {
        entry.requiredAvailable = MathBN.add(
          entry.requiredAvailable,
          curr.quantity
        )
      }
      locationMap.set(curr.location_id, entry)

      acc.set(curr.inventory_item_id, locationMap)
      return acc
    }, new Map())

    if (this.hasKnexTransaction(context)) {
      const orderedPairs = Array.from(adjustments.entries())
        .flatMap(([inventory_item_id, locMap]) =>
          Array.from(locMap.entries()).map(([location_id, adj]) => ({
            inventory_item_id,
            location_id,
            total: Number(adj.total),
            requiredAvailable: Number(adj.requiredAvailable),
          }))
        )
        .sort((a, b) => {
          const cmp = a.inventory_item_id.localeCompare(b.inventory_item_id)
          return cmp !== 0 ? cmp : a.location_id.localeCompare(b.location_id)
        })

      for (const pair of orderedPairs) {
        if (pair.total === 0) {
          continue
        }
        const updatedRow =
          await this.inventoryLevelService_.atomicIncrementReservedQuantity(
            pair.inventory_item_id,
            pair.location_id,
            pair.total,
            pair.requiredAvailable,
            context
          )
        if (!updatedRow) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Not enough stock available for item ${pair.inventory_item_id} at location ${pair.location_id}`,
            MedusaError.Codes.INSUFFICIENT_INVENTORY
          )
        }
      }
    } else {
      const levelAdjustmentUpdates = inventoryLevels.map((level) => {
        const adj = adjustments
          .get(level.inventory_item_id)
          ?.get(level.location_id)

        if (!adj || !adj.total) {
          return
        }

        return {
          id: level.id,
          reserved_quantity: MathBN.add(level.reserved_quantity, adj.total),
        }
      })

      await this.inventoryLevelService_.update(levelAdjustmentUpdates, context)
    }

    return created
  }

  @InjectManager()
  @EmitEvents()
  async atomicDeductInventory(
    input: AtomicDeductInventoryInput,
    @MedusaContext() context: Context = {}
  ): Promise<{ already_deducted: boolean; transactions: any[] }> {
    const result = await this.atomicDeductInventory_(input, context)
    const serialized = await this.baseRepository_.serialize<any[]>(
      result.transactions
    )
    return {
      already_deducted: result.already_deducted,
      transactions: Array.isArray(serialized) ? serialized : [serialized],
    }
  }

  @InjectTransactionManager()
  async atomicDeductInventory_(
    input: AtomicDeductInventoryInput,
    @MedusaContext() context: Context = {}
  ): Promise<{ already_deducted: boolean; transactions: any[] }> {
    const reason = input.reason || "sale"
    const lockKey = `inv_deduct:${input.reference_type}:${input.reference_id}:${reason}`

    await this.inventoryLevelService_.acquireAdvisoryTransactionLock(
      lockKey,
      context
    )

    const existingTx = await this.inventoryTransactionService_.list(
      {
        reference_type: input.reference_type,
        reference_id: input.reference_id,
        reason,
      },
      { take: 1 },
      context
    )
    if (Array.isArray(existingTx) && existingTx.length > 0) {
      return { already_deducted: true, transactions: existingTx }
    }

    const items = (input.items ?? []).filter(
      (i) => i.inventory_item_id && i.location_id && Number(i.quantity) > 0
    )
    if (items.length === 0) {
      return { already_deducted: false, transactions: [] }
    }

    const pairs = items.map((i) => ({
      inventory_item_id: i.inventory_item_id,
      location_id: i.location_id,
    }))
    if (this.hasKnexTransaction(context)) {
      await this.inventoryLevelService_.lockInventoryLevelsForUpdate(
        pairs,
        context
      )
    }

    const uniqueLineItemIds = Array.from(
      new Set(
        items.flatMap((i) =>
          Array.isArray(i.line_item_ids) ? i.line_item_ids.filter(Boolean) : []
        )
      )
    )
    if (uniqueLineItemIds.length > 0) {
      await this.deleteReservationItemsByLineItem_(uniqueLineItemIds, context)
      if (
        this.hasKnexTransaction(context) &&
        typeof (context.transactionManager as any)?.flush === "function"
      ) {
        await (context.transactionManager as any).flush()
      }
    }

    const aggregated = new Map<
      string,
      {
        inventory_item_id: string
        location_id: string
        totalQty: number
        requiredAvailable: number
        items: AtomicDeductInventoryItemInput[]
      }
    >()

    for (const item of items) {
      const qty = Math.max(0, Math.floor(Number(item.quantity)))
      if (qty <= 0) continue
      const key = `${item.inventory_item_id}:${item.location_id}`
      const existing = aggregated.get(key)
      if (existing) {
        existing.totalQty += qty
        if (!item.allow_backorder) {
          existing.requiredAvailable += qty
        }
        existing.items.push({ ...item, quantity: qty })
      } else {
        aggregated.set(key, {
          inventory_item_id: item.inventory_item_id,
          location_id: item.location_id,
          totalQty: qty,
          requiredAvailable: item.allow_backorder ? 0 : qty,
          items: [{ ...item, quantity: qty }],
        })
      }
    }

    const sortedGroups = Array.from(aggregated.values()).sort((a, b) => {
      const cmp = a.inventory_item_id.localeCompare(b.inventory_item_id)
      return cmp !== 0 ? cmp : a.location_id.localeCompare(b.location_id)
    })

    const txRecords: CreateInventoryTransactionInput[] = []

    if (this.hasKnexTransaction(context)) {
      for (const group of sortedGroups) {
        const deducted =
          await this.inventoryLevelService_.atomicDeductStockedQuantity(
            group.inventory_item_id,
            group.location_id,
            group.totalQty,
            group.requiredAvailable,
            context
          )

        if (!deducted) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Not enough stock available for item ${group.inventory_item_id} at location ${group.location_id}`,
            MedusaError.Codes.INSUFFICIENT_INVENTORY
          )
        }

        let runningBefore = deducted.quantityBefore
        for (const item of group.items) {
          const runningAfter = runningBefore - item.quantity
          txRecords.push({
            inventory_item_id: item.inventory_item_id,
            inventory_level_id:
              item.inventory_level_id ?? deducted.row.id ?? null,
            product_id: item.product_id ?? null,
            variant_id: item.variant_id ?? null,
            location_id: item.location_id,
            quantity_before: runningBefore,
            quantity_change: -item.quantity,
            quantity_after: runningAfter,
            type: "decrease",
            reason,
            note:
              item.note ??
              input.note ??
              `Order ${input.reference_id} completed`,
            reference_type: input.reference_type,
            reference_id: input.reference_id,
            created_by: input.created_by ?? "system",
          })
          runningBefore = runningAfter
        }
      }
    } else {
      const levels = await this.ensureInventoryLevels(
        sortedGroups.map((g) => ({
          inventory_item_id: g.inventory_item_id,
          location_id: g.location_id,
          quantity: g.requiredAvailable,
          allow_backorder: g.requiredAvailable === 0,
        })),
        { validateQuantityAtLocation: true },
        context
      )

      const levelByKey = new Map<string, InventoryTypes.InventoryLevelDTO>(
        levels.map((l) => [`${l.inventory_item_id}:${l.location_id}`, l])
      )

      const levelUpdates: Array<{ id: string; stocked_quantity: number }> = []
      for (const group of sortedGroups) {
        const level = levelByKey.get(
          `${group.inventory_item_id}:${group.location_id}`
        )!
        const currentStocked = Number(level.stocked_quantity ?? 0)
        const currentReserved = Number(level.reserved_quantity ?? 0)
        const available = currentStocked - currentReserved
        if (
          group.requiredAvailable > 0 &&
          (available < group.requiredAvailable ||
            currentStocked < group.requiredAvailable)
        ) {
          throw new MedusaError(
            MedusaError.Types.CONFLICT,
            `Not enough stock available for item ${group.inventory_item_id} at location ${group.location_id}`,
            MedusaError.Codes.INSUFFICIENT_INVENTORY
          )
        }

        const resultingStock = currentStocked - group.totalQty
        levelUpdates.push({
          id: level.id,
          stocked_quantity: resultingStock,
        })

        let runningBefore = currentStocked
        for (const item of group.items) {
          const runningAfter = runningBefore - item.quantity
          txRecords.push({
            inventory_item_id: item.inventory_item_id,
            inventory_level_id: item.inventory_level_id ?? level.id ?? null,
            product_id: item.product_id ?? null,
            variant_id: item.variant_id ?? null,
            location_id: item.location_id,
            quantity_before: runningBefore,
            quantity_change: -item.quantity,
            quantity_after: runningAfter,
            type: "decrease",
            reason,
            note:
              item.note ??
              input.note ??
              `Order ${input.reference_id} completed`,
            reference_type: input.reference_type,
            reference_id: input.reference_id,
            created_by: input.created_by ?? "system",
          })
          runningBefore = runningAfter
        }
      }

      if (levelUpdates.length > 0) {
        await this.inventoryLevelService_.update(levelUpdates, context)
      }
    }

    const createdTx =
      txRecords.length > 0
        ? await this.inventoryTransactionService_.create(txRecords, context)
        : []

    return {
      already_deducted: false,
      transactions: Array.isArray(createdTx) ? createdTx : [createdTx],
    }
  }

  @InjectManager()
  @EmitEvents()
  async atomicRestoreInventory(
    input: AtomicRestoreInventoryInput,
    @MedusaContext() context: Context = {}
  ): Promise<{ already_restored: boolean; transactions: any[] }> {
    const result = await this.atomicRestoreInventory_(input, context)
    const serialized = await this.baseRepository_.serialize<any[]>(
      result.transactions
    )
    return {
      already_restored: result.already_restored,
      transactions: Array.isArray(serialized) ? serialized : [serialized],
    }
  }

  @InjectTransactionManager()
  async atomicRestoreInventory_(
    input: AtomicRestoreInventoryInput,
    @MedusaContext() context: Context = {}
  ): Promise<{ already_restored: boolean; transactions: any[] }> {
    const reason = input.reason || "cancellation"
    const lockKey = `inv_restore:${input.reference_type}:${input.reference_id}:${reason}`

    await this.inventoryLevelService_.acquireAdvisoryTransactionLock(
      lockKey,
      context
    )

    const existingTx = await this.inventoryTransactionService_.list(
      {
        reference_type: input.reference_type,
        reference_id: input.reference_id,
        reason,
      },
      { take: 1 },
      context
    )
    if (Array.isArray(existingTx) && existingTx.length > 0) {
      return { already_restored: true, transactions: existingTx }
    }

    let items: AtomicRestoreInventoryItemInput[] = (input.items ?? []).filter(
      (i) => i.inventory_item_id && i.location_id && Number(i.quantity) > 0
    )

    if (items.length === 0 && input.source_sale_reference_id) {
      const saleTransactions = await this.inventoryTransactionService_.list(
        {
          reference_type: input.reference_type,
          reference_id: input.source_sale_reference_id,
          reason: "sale",
        },
        {},
        context
      )
      items = (saleTransactions ?? [])
        .map((tx: any) => ({
          inventory_item_id: tx.inventory_item_id,
          location_id: tx.location_id,
          inventory_level_id: tx.inventory_level_id ?? null,
          product_id: tx.product_id ?? null,
          variant_id: tx.variant_id ?? null,
          quantity: Math.abs(Number(tx.quantity_change ?? 0)),
        }))
        .filter(
          (i) => i.inventory_item_id && i.location_id && Number(i.quantity) > 0
        )
    }

    if (items.length === 0) {
      return { already_restored: false, transactions: [] }
    }

    const pairs = items.map((i) => ({
      inventory_item_id: i.inventory_item_id,
      location_id: i.location_id,
    }))
    if (this.hasKnexTransaction(context)) {
      await this.inventoryLevelService_.lockInventoryLevelsForUpdate(
        pairs,
        context
      )
    }

    const aggregated = new Map<
      string,
      {
        inventory_item_id: string
        location_id: string
        totalQty: number
        items: AtomicRestoreInventoryItemInput[]
      }
    >()
    for (const item of items) {
      const qty = Math.max(0, Math.floor(Number(item.quantity)))
      if (qty <= 0) continue
      const key = `${item.inventory_item_id}:${item.location_id}`
      const existing = aggregated.get(key)
      if (existing) {
        existing.totalQty += qty
        existing.items.push({ ...item, quantity: qty })
      } else {
        aggregated.set(key, {
          inventory_item_id: item.inventory_item_id,
          location_id: item.location_id,
          totalQty: qty,
          items: [{ ...item, quantity: qty }],
        })
      }
    }

    const sortedGroups = Array.from(aggregated.values()).sort((a, b) => {
      const cmp = a.inventory_item_id.localeCompare(b.inventory_item_id)
      return cmp !== 0 ? cmp : a.location_id.localeCompare(b.location_id)
    })

    const txRecords: CreateInventoryTransactionInput[] = []

    if (this.hasKnexTransaction(context)) {
      for (const group of sortedGroups) {
        const restored =
          await this.inventoryLevelService_.atomicIncrementStockedQuantity(
            group.inventory_item_id,
            group.location_id,
            group.totalQty,
            context
          )
        if (!restored) {
          throw new MedusaError(
            MedusaError.Types.NOT_FOUND,
            `Inventory level for item ${group.inventory_item_id} and location ${group.location_id} not found`
          )
        }
        let runningBefore = restored.quantityBefore
        for (const item of group.items) {
          const runningAfter = runningBefore + item.quantity
          txRecords.push({
            inventory_item_id: item.inventory_item_id,
            inventory_level_id:
              item.inventory_level_id ?? restored.row.id ?? null,
            product_id: item.product_id ?? null,
            variant_id: item.variant_id ?? null,
            location_id: item.location_id,
            quantity_before: runningBefore,
            quantity_change: item.quantity,
            quantity_after: runningAfter,
            type: "increase",
            reason,
            note:
              item.note ??
              input.note ??
              `${input.reference_type} ${input.reference_id} restored`,
            reference_type: input.reference_type,
            reference_id: item.reference_id ?? input.reference_id,
            created_by: input.created_by ?? "system",
          })
          runningBefore = runningAfter
        }
      }
    } else {
      const levels = await this.ensureInventoryLevels(
        sortedGroups.map((g) => ({
          inventory_item_id: g.inventory_item_id,
          location_id: g.location_id,
        })),
        undefined,
        context
      )
      const levelByKey = new Map<string, InventoryTypes.InventoryLevelDTO>(
        levels.map((l) => [`${l.inventory_item_id}:${l.location_id}`, l])
      )
      const levelUpdates: Array<{ id: string; stocked_quantity: number }> = []
      for (const group of sortedGroups) {
        const level = levelByKey.get(
          `${group.inventory_item_id}:${group.location_id}`
        )!
        const currentStocked = Number(level.stocked_quantity ?? 0)
        const resultingStock = currentStocked + group.totalQty
        levelUpdates.push({
          id: level.id,
          stocked_quantity: resultingStock,
        })
        let runningBefore = currentStocked
        for (const item of group.items) {
          const runningAfter = runningBefore + item.quantity
          txRecords.push({
            inventory_item_id: item.inventory_item_id,
            inventory_level_id: item.inventory_level_id ?? level.id ?? null,
            product_id: item.product_id ?? null,
            variant_id: item.variant_id ?? null,
            location_id: item.location_id,
            quantity_before: runningBefore,
            quantity_change: item.quantity,
            quantity_after: runningAfter,
            type: "increase",
            reason,
            note:
              item.note ??
              input.note ??
              `${input.reference_type} ${input.reference_id} restored`,
            reference_type: input.reference_type,
            reference_id: item.reference_id ?? input.reference_id,
            created_by: input.created_by ?? "system",
          })
          runningBefore = runningAfter
        }
      }
      if (levelUpdates.length > 0) {
        await this.inventoryLevelService_.update(levelUpdates, context)
      }
    }

    const createdTx =
      txRecords.length > 0
        ? await this.inventoryTransactionService_.create(txRecords, context)
        : []

    return {
      already_restored: false,
      transactions: Array.isArray(createdTx) ? createdTx : [createdTx],
    }
  }

  // @ts-expect-error
  createInventoryItems(
    input: InventoryTypes.CreateInventoryItemInput,
    context?: Context
  ): Promise<InventoryTypes.InventoryItemDTO>
  createInventoryItems(
    input: InventoryTypes.CreateInventoryItemInput[],
    context?: Context
  ): Promise<InventoryTypes.InventoryItemDTO[]>

  @InjectManager()
  @EmitEvents()
  async createInventoryItems(
    input:
      | InventoryTypes.CreateInventoryItemInput
      | InventoryTypes.CreateInventoryItemInput[],
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.InventoryItemDTO | InventoryTypes.InventoryItemDTO[]
  > {
    const toCreate = this.sanitizeInventoryItemInput(
      Array.isArray(input) ? input : [input]
    )
    const result = await this.createInventoryItems_(toCreate, context)

    const serializedItems = await this.baseRepository_.serialize<
      InventoryTypes.InventoryItemDTO | InventoryTypes.InventoryItemDTO[]
    >(result)

    return Array.isArray(input) ? serializedItems : serializedItems[0]
  }

  @InjectTransactionManager()
  async createInventoryItems_(
    input: InventoryTypes.CreateInventoryItemInput[],
    @MedusaContext() context: Context = {}
  ): Promise<InventoryTypes.InventoryItemDTO[]> {
    return await this.inventoryItemService_.create(input, context)
  }

  // @ts-ignore
  createInventoryLevels(
    input: InventoryTypes.CreateInventoryLevelInput,
    context?: Context
  ): Promise<InventoryTypes.InventoryLevelDTO>
  // @ts-expect-error
  createInventoryLevels(
    input: InventoryTypes.CreateInventoryLevelInput[],
    context?: Context
  ): Promise<InventoryTypes.InventoryLevelDTO[]>

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async createInventoryLevels(
    input:
      | InventoryTypes.CreateInventoryLevelInput[]
      | InventoryTypes.CreateInventoryLevelInput,
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.InventoryLevelDTO[] | InventoryTypes.InventoryLevelDTO
  > {
    const toCreate = this.sanitizeInventoryLevelInput(
      Array.isArray(input) ? input : [input]
    )

    const created = await this.createInventoryLevels_(toCreate, context)

    const serialized = await this.baseRepository_.serialize<
      InventoryTypes.InventoryLevelDTO[] | InventoryTypes.InventoryLevelDTO
    >(created)

    return Array.isArray(input) ? serialized : serialized[0]
  }

  @InjectTransactionManager()
  async createInventoryLevels_(
    input: InventoryTypes.CreateInventoryLevelInput[],
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof InventoryLevel>[]> {
    return await this.inventoryLevelService_.create(input, context)
  }

  // @ts-expect-error
  updateInventoryItems(
    input: InventoryTypes.UpdateInventoryItemInput[],
    context?: Context
  ): Promise<InventoryTypes.InventoryItemDTO[]>
  // @ts-expect-error
  updateInventoryItems(
    input: InventoryTypes.UpdateInventoryItemInput,
    context?: Context
  ): Promise<InventoryTypes.InventoryItemDTO>

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async updateInventoryItems(
    input:
      | InventoryTypes.UpdateInventoryItemInput
      | InventoryTypes.UpdateInventoryItemInput[],
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.InventoryItemDTO | InventoryTypes.InventoryItemDTO[]
  > {
    const updates = this.sanitizeInventoryItemInput(
      Array.isArray(input) ? input : [input]
    )

    const result = await this.updateInventoryItems_(updates, context)

    const serializedItems = await this.baseRepository_.serialize<
      InventoryTypes.InventoryItemDTO | InventoryTypes.InventoryItemDTO[]
    >(result)

    return Array.isArray(input) ? serializedItems : serializedItems[0]
  }

  @InjectTransactionManager()
  async updateInventoryItems_(
    input: (Partial<InventoryTypes.CreateInventoryItemInput> & {
      id: string
    })[],
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof InventoryItem>[]> {
    return await this.inventoryItemService_.update(input, context)
  }

  @InjectManager()
  @EmitEvents()
  async deleteInventoryItemLevelByLocationId(
    locationId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<[object[], Record<string, unknown[]>]> {
    const result = await this.inventoryLevelService_.softDelete(
      { location_id: locationId },
      context
    )

    return result
  }

  /**
   * Deletes an inventory level
   * @param inventoryItemId - the id of the inventory item associated with the level
   * @param locationId - the id of the location associated with the level
   * @param context
   */
  @InjectTransactionManager()
  @EmitEvents()
  async deleteInventoryLevel(
    inventoryItemId: string,
    locationId: string,
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    const [inventoryLevel] = await this.inventoryLevelService_.list(
      { inventory_item_id: inventoryItemId, location_id: locationId },
      { take: 1 },
      context
    )

    if (!inventoryLevel) {
      return
    }

    await this.inventoryLevelService_.delete(inventoryLevel.id, context)
  }

  // @ts-ignore
  async updateInventoryLevels(
    updates: InventoryTypes.UpdateInventoryLevelInput[],
    context?: Context
  ): Promise<InventoryTypes.InventoryLevelDTO[]>
  // @ts-expect-error
  async updateInventoryLevels(
    updates: InventoryTypes.UpdateInventoryLevelInput,
    context?: Context
  ): Promise<InventoryTypes.InventoryLevelDTO>

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async updateInventoryLevels(
    updates:
      | InventoryTypes.UpdateInventoryLevelInput[]
      | InventoryTypes.UpdateInventoryLevelInput,
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.InventoryLevelDTO | InventoryTypes.InventoryLevelDTO[]
  > {
    const input = this.sanitizeInventoryLevelInput(
      Array.isArray(updates) ? updates : [updates]
    )

    const levels = await this.updateInventoryLevels_(input, context)

    const updatedLevels = await this.baseRepository_.serialize<
      InventoryTypes.InventoryLevelDTO | InventoryTypes.InventoryLevelDTO[]
    >(levels)

    return Array.isArray(updates) ? updatedLevels : updatedLevels[0]
  }

  @InjectTransactionManager()
  async updateInventoryLevels_(
    updates: InventoryTypes.UpdateInventoryLevelInput[],
    @MedusaContext() context: Context = {}
  ) {
    const inventoryLevels = await this.ensureInventoryLevels(
      updates.map(({ location_id, inventory_item_id }) => ({
        location_id,
        inventory_item_id,
      })),
      undefined,
      context
    )

    const levelMap = inventoryLevels.reduce((acc, curr) => {
      const inventoryLevelMap = acc.get(curr.inventory_item_id) ?? new Map()
      inventoryLevelMap.set(curr.location_id, curr.id)
      acc.set(curr.inventory_item_id, inventoryLevelMap)
      return acc
    }, new Map())

    const updatesWithIds = updates.map((update) => {
      const id = levelMap.get(update.inventory_item_id).get(update.location_id)

      return { id, ...update }
    })

    return await this.inventoryLevelService_.update(updatesWithIds, context)
  }

  /**
   * Updates a reservation item
   * @param reservationItemId
   * @param input - the input object
   * @param context
   * @param context
   * @return The updated inventory level
   */
  // @ts-expect-error
  async updateReservationItems(
    input: InventoryTypes.UpdateReservationItemInput[],
    context?: Context
  ): Promise<InventoryTypes.ReservationItemDTO[]>
  // @ts-expect-error
  async updateReservationItems(
    input: InventoryTypes.UpdateReservationItemInput,
    context?: Context
  ): Promise<InventoryTypes.ReservationItemDTO>

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async updateReservationItems(
    input:
      | InventoryTypes.UpdateReservationItemInput
      | InventoryTypes.UpdateReservationItemInput[],
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.ReservationItemDTO | InventoryTypes.ReservationItemDTO[]
  > {
    const update = Array.isArray(input) ? input : [input]
    const result = await this.updateReservationItems_(update, context)

    const serialized = await this.baseRepository_.serialize<
      InventoryTypes.ReservationItemDTO | InventoryTypes.ReservationItemDTO[]
    >(result)

    return Array.isArray(input) ? serialized : serialized[0]
  }

  @InjectTransactionManager()
  async updateReservationItems_(
    input: (InventoryTypes.UpdateReservationItemInput & { id: string })[],
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof ReservationItem>[]> {
    const ids = input.map((u) => u.id)
    const reservationItems = await this.reservationItemService_.list(
      { id: ids },
      {},
      context
    )

    const diff = arrayDifference(
      ids,
      reservationItems.map((i) => i.id)
    )

    if (diff.length) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `Reservation item with id ${diff.join(", ")} not found`
      )
    }

    const reservationMap: Map<string, ReservationItemDTO> = new Map(
      reservationItems.map((r) => [r.id, r])
    )

    const adjustments: Map<string, Map<string, number>> = input.reduce(
      (acc, update) => {
        const reservation = reservationMap.get(update.id)!
        const locationMap = acc.get(reservation.inventory_item_id) ?? new Map()

        if (
          isDefined(update.location_id) &&
          update.location_id !== reservation.location_id
        ) {
          const reservationLocationAdjustment =
            locationMap.get(reservation.location_id) ?? 0

          locationMap.set(
            reservation.location_id,
            MathBN.sub(reservationLocationAdjustment, reservation.quantity)
          )

          const updateLocationAdjustment =
            locationMap.get(update.location_id) ?? 0

          locationMap.set(
            update.location_id,
            MathBN.add(
              updateLocationAdjustment,
              update.quantity || reservation.quantity
            )
          )
        } else if (
          isDefined(update.quantity) &&
          !MathBN.eq(update.quantity, reservation.quantity)
        ) {
          const locationAdjustment =
            locationMap.get(reservation.location_id) ?? 0

          locationMap.set(
            reservation.location_id,
            MathBN.add(
              locationAdjustment,
              MathBN.sub(update.quantity!, reservation.quantity)
            )
          )
        }

        acc.set(reservation.inventory_item_id, locationMap)

        return acc
      },
      new Map()
    )
    const availabilityData = input.map((data) => {
      const reservation = reservationMap.get(data.id)!

      let adjustment = data.quantity
        ? MathBN.sub(data.quantity, reservation.quantity)
        : 0

      if (MathBN.lt(adjustment, 0)) {
        adjustment = 0
      }

      return {
        inventory_item_id: reservation.inventory_item_id,
        location_id: data.location_id ?? reservation.location_id,
        quantity: adjustment,
        allow_backorder:
          data.allow_backorder || reservation.allow_backorder || false,
      }
    })

    const inventoryLevels = await this.ensureInventoryLevels(
      availabilityData,
      {
        validateQuantityAtLocation: true,
      },
      context
    )

    const result = await this.reservationItemService_.update(input, context)

    const levelAdjustmentUpdates = inventoryLevels
      .map((level) => {
        const adjustment = adjustments
          .get(level.inventory_item_id)
          ?.get(level.location_id)

        if (!adjustment) {
          return
        }

        return {
          id: level.id,
          reserved_quantity: MathBN.add(level.reserved_quantity, adjustment),
        }
      })
      .filter(Boolean)

    await this.inventoryLevelService_.update(levelAdjustmentUpdates, context)

    return result
  }

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async deleteReservationItems(
    ids: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.deleteReservationItems_(ids, context)
  }

  @InjectTransactionManager()
  protected async deleteReservationItems_(
    ids: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    const reservations: InventoryTypes.ReservationItemDTO[] =
      await this.reservationItemService_.list({ id: ids }, {}, context)

    await super.deleteReservationItems(ids, context)

    await this.adjustInventoryLevelsForReservationsDeletion(
      reservations,
      context
    )
  }

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async softDeleteReservationItems(
    ids: string | string[],
    config?: SoftDeleteReturn<string>,
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.softDeleteReservationItems_(ids, config, context)
  }

  @InjectTransactionManager()
  protected async softDeleteReservationItems_(
    ids: string | string[],
    config?: SoftDeleteReturn<string>,
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    const reservations: InventoryTypes.ReservationItemDTO[] =
      await this.reservationItemService_.list({ id: ids }, {}, context)

    await super.softDeleteReservationItems(ids, config, context)

    await this.adjustInventoryLevelsForReservationsDeletion(
      reservations,
      context
    )
  }

  @InjectManager()
  @EmitEvents()
  // @ts-expect-error
  async restoreReservationItems(
    ids: string | string[],
    config?: RestoreReturn<string>,
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.restoreReservationItems_(ids, config, context)
  }

  @InjectTransactionManager()
  protected async restoreReservationItems_(
    ids: string | string[],
    config?: RestoreReturn<string>,
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    await super.restoreReservationItems({ id: ids }, config, context)

    const reservations: InventoryTypes.ReservationItemDTO[] =
      await super.listReservationItems({ id: ids }, {}, context)

    await this.adjustInventoryLevelsForReservationsRestore(
      reservations,
      context
    )
  }

  @InjectManager()
  @EmitEvents()
  async deleteReservationItemByLocationId(
    locationId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.deleteReservationItemByLocationId_(locationId, context)
  }

  @InjectTransactionManager()
  protected async deleteReservationItemByLocationId_(
    locationId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    const reservations: InventoryTypes.ReservationItemDTO[] =
      await this.reservationItemService_.list(
        { location_id: locationId },
        {},
        context
      )

    await this.reservationItemService_.softDelete(
      { location_id: locationId },
      context
    )

    await this.adjustInventoryLevelsForReservationsDeletion(
      reservations,
      context
    )
  }

  /**
   * Deletes reservation items by line item
   * @param lineItemId - the id of the line item associated with the reservation item
   * @param context
   */

  @InjectManager()
  @EmitEvents()
  async deleteReservationItemsByLineItem(
    lineItemId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.deleteReservationItemsByLineItem_(lineItemId, context)
  }

  @InjectTransactionManager()
  protected async deleteReservationItemsByLineItem_(
    lineItemId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    const reservations: InventoryTypes.ReservationItemDTO[] =
      await this.reservationItemService_.list(
        { line_item_id: lineItemId },
        {},
        context
      )

    await this.reservationItemService_.softDelete(
      { line_item_id: lineItemId },
      context
    )

    await this.adjustInventoryLevelsForReservationsDeletion(
      reservations,
      context
    )
  }

  /**
   * Deletes reservation items by line item
   * @param lineItemId - the id of the line item associated with the reservation item
   * @param context
   */

  @InjectManager()
  @EmitEvents()
  async restoreReservationItemsByLineItem(
    lineItemId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    return await this.restoreReservationItemsByLineItem_(lineItemId, context)
  }

  @InjectTransactionManager()
  protected async restoreReservationItemsByLineItem_(
    lineItemId: string | string[],
    @MedusaContext() context: Context = {}
  ): Promise<void> {
    await this.reservationItemService_.restore(
      { line_item_id: lineItemId },
      context
    )

    const reservations: InventoryTypes.ReservationItemDTO[] =
      await this.reservationItemService_.list(
        { line_item_id: lineItemId },
        {},
        context
      )

    await this.adjustInventoryLevelsForReservationsRestore(
      reservations,
      context
    )
  }

  /**
   * Adjusts the inventory level for a given inventory item and location.
   * @param inventoryItemId - the id of the inventory item
   * @param locationId - the id of the location
   * @param adjustment - the number to adjust the inventory by (can be positive or negative)
   * @param context
   * @return The updated inventory level
   * @throws when the inventory level is not found
   */
  adjustInventory(
    inventoryItemId: string,
    locationId: string,
    adjustment: BigNumberInput,
    context: Context
  ): Promise<InventoryTypes.InventoryLevelDTO>

  adjustInventory(
    data: {
      inventoryItemId: string
      locationId: string
      adjustment: BigNumberInput
    }[],
    context: Context
  ): Promise<InventoryTypes.InventoryLevelDTO[]>

  @InjectManager()
  @EmitEvents()
  async adjustInventory(
    inventoryItemIdOrData: string | any,
    locationId?: string | Context,
    adjustment?: BigNumberInput,
    @MedusaContext() context: Context = {}
  ): Promise<
    InventoryTypes.InventoryLevelDTO | InventoryTypes.InventoryLevelDTO[]
  > {
    let all: any = inventoryItemIdOrData

    if (isString(inventoryItemIdOrData)) {
      all = [
        {
          inventoryItemId: inventoryItemIdOrData,
          locationId,
          adjustment,
        },
      ]
    }

    const results: InferEntityType<typeof InventoryLevel>[] = []

    for (const data of all) {
      const result = await this.adjustInventory_(
        data.inventoryItemId,
        data.locationId,
        data.adjustment,
        context
      )
      results.push(result)
    }

    return await this.baseRepository_.serialize<InventoryTypes.InventoryLevelDTO>(
      Array.isArray(inventoryItemIdOrData) ? results : results[0]
    )
  }

  @InjectTransactionManager()
  async adjustInventory_(
    inventoryItemId: string,
    locationId: string,
    adjustment: BigNumberInput,
    @MedusaContext() context: Context = {}
  ): Promise<InferEntityType<typeof InventoryLevel>> {
    if (this.hasKnexTransaction(context)) {
      await this.inventoryLevelService_.lockInventoryLevelsForUpdate(
        [{ inventory_item_id: inventoryItemId, location_id: locationId }],
        context
      )
    }

    const [inventoryLevel] = await this.inventoryLevelService_.list(
      { inventory_item_id: inventoryItemId, location_id: locationId },
      {},
      context
    )

    if (!inventoryLevel) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Inventory level for item ${inventoryItemId} and location ${locationId} not found`
      )
    }

    const result = await this.inventoryLevelService_.update(
      {
        id: inventoryLevel.id,
        stocked_quantity: MathBN.add(
          inventoryLevel.stocked_quantity,
          adjustment
        ),
      },
      context
    )

    return result
  }

  @InjectManager()
  async retrieveInventoryLevelByItemAndLocation(
    inventoryItemId: string,
    locationId: string,
    @MedusaContext() context: Context = {}
  ): Promise<InventoryTypes.InventoryLevelDTO> {
    const [inventoryLevel] = await this.listInventoryLevels(
      { inventory_item_id: inventoryItemId, location_id: locationId },
      {},
      context
    )

    if (!inventoryLevel) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Inventory level for item ${inventoryItemId} and location ${locationId} not found`
      )
    }

    return inventoryLevel
  }

  /**
   * Retrieves the available quantity of a given inventory item in a given location.
   * @param inventoryItemId - the id of the inventory item
   * @param locationIds - the ids of the locations to check
   * @param context
   * @return The available quantity
   * @throws when the inventory item is not found
   */
  @InjectManager()
  async retrieveAvailableQuantity(
    inventoryItemId: string,
    locationIds: string[],
    @MedusaContext() context: Context = {}
  ): Promise<BigNumber> {
    if (locationIds.length === 0) {
      return new BigNumber(0)
    }

    await this.inventoryItemService_.retrieve(
      inventoryItemId,
      {
        select: ["id"],
      },
      context
    )

    const availableQuantity =
      await this.inventoryLevelService_.getAvailableQuantity(
        inventoryItemId,
        locationIds,
        context
      )

    return availableQuantity
  }

  /**
   * Retrieves the stocked quantity of a given inventory item in a given location.
   * @param inventoryItemId - the id of the inventory item
   * @param locationIds - the ids of the locations to check
   * @param context
   * @return The stocked quantity
   * @throws when the inventory item is not found
   */
  @InjectManager()
  async retrieveStockedQuantity(
    inventoryItemId: string,
    locationIds: string[],
    @MedusaContext() context: Context = {}
  ): Promise<BigNumber> {
    if (locationIds.length === 0) {
      return new BigNumber(0)
    }

    // Throws if item does not exist
    await this.inventoryItemService_.retrieve(
      inventoryItemId,
      {
        select: ["id"],
      },
      context
    )

    const stockedQuantity =
      await this.inventoryLevelService_.retrieveStockedQuantity(
        inventoryItemId,
        locationIds,
        context
      )

    return stockedQuantity
  }

  /**
   * Retrieves the reserved quantity of a given inventory item in a given location.
   * @param inventoryItemId - the id of the inventory item
   * @param locationIds - the ids of the locations to check
   * @param context
   * @return The reserved quantity
   * @throws when the inventory item is not found
   */
  @InjectManager()
  async retrieveReservedQuantity(
    inventoryItemId: string,
    locationIds: string[],
    @MedusaContext() context: Context = {}
  ): Promise<BigNumber> {
    // Throws if item does not exist
    await this.inventoryItemService_.retrieve(
      inventoryItemId,
      {
        select: ["id"],
      },
      context
    )

    if (locationIds.length === 0) {
      return new BigNumber(0)
    }

    const reservedQuantity =
      await this.inventoryLevelService_.getReservedQuantity(
        inventoryItemId,
        locationIds,
        context
      )

    return reservedQuantity
  }

  /**
   * Confirms whether there is sufficient inventory for a given quantity of a given inventory item in a given location.
   * @param inventoryItemId - the id of the inventory item
   * @param locationIds - the ids of the locations to check
   * @param quantity - the quantity to check
   * @param context
   * @return Whether there is sufficient inventory
   */
  @InjectManager()
  async confirmInventory(
    inventoryItemId: string,
    locationIds: string[],
    quantity: BigNumberInput,
    @MedusaContext() context: Context = {}
  ): Promise<boolean> {
    const availableQuantity = await this.retrieveAvailableQuantity(
      inventoryItemId,
      locationIds,
      context
    )
    return MathBN.gte(availableQuantity, quantity)
  }

  private async adjustInventoryLevelsForReservationsDeletion(
    reservations: ReservationItemDTO[],
    context: Context
  ): Promise<void> {
    await this.adjustInventoryLevelsForReservations_(
      reservations,
      true,
      context
    )
  }

  private async adjustInventoryLevelsForReservationsRestore(
    reservations: ReservationItemDTO[],
    context: Context
  ): Promise<void> {
    await this.adjustInventoryLevelsForReservations_(
      reservations,
      false,
      context
    )
  }

  private async adjustInventoryLevelsForReservations_(
    reservations: ReservationItemDTO[],
    isDelete: boolean,
    context: Context
  ): Promise<void> {
    const multiplier = isDelete ? -1 : 1
    const inventoryLevels = await this.ensureInventoryLevels(
      reservations.map((r) => ({
        inventory_item_id: r.inventory_item_id,
        location_id: r.location_id,
      })),
      undefined,
      context
    )

    const inventoryLevelAdjustments: Map<
      string,
      Map<string, number>
    > = reservations.reduce((acc, curr) => {
      const inventoryLevelMap = acc.get(curr.inventory_item_id) ?? new Map()

      const adjustment = inventoryLevelMap.has(curr.location_id)
        ? MathBN.add(
            inventoryLevelMap.get(curr.location_id),
            MathBN.mult(curr.quantity, multiplier)
          )
        : MathBN.mult(curr.quantity, multiplier)

      inventoryLevelMap.set(curr.location_id, adjustment)
      acc.set(curr.inventory_item_id, inventoryLevelMap)
      return acc
    }, new Map())

    const levelAdjustmentUpdates = inventoryLevels.map((level) => {
      const adjustment = inventoryLevelAdjustments
        .get(level.inventory_item_id)
        ?.get(level.location_id)

      if (!adjustment) {
        return
      }

      return {
        id: level.id,
        reserved_quantity: MathBN.add(level.reserved_quantity, adjustment),
      }
    })

    await this.inventoryLevelService_.update(levelAdjustmentUpdates, context)
  }
}
