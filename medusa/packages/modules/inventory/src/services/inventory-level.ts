import { Context } from "@medusajs/framework/types"
import { BigNumber, ModulesSdkUtils } from "@medusajs/framework/utils"
import { applyEntityHooks } from "../utils/apply-decorators"

import { InventoryLevel } from "@models"
import {
  InventoryLevelRepository,
  LockedInventoryLevelRow,
} from "@repositories"

type InjectedDependencies = {
  inventoryLevelRepository: InventoryLevelRepository
}

export default class InventoryLevelService extends ModulesSdkUtils.MedusaInternalService<
  InjectedDependencies,
  typeof InventoryLevel
>(InventoryLevel) {
  protected readonly inventoryLevelRepository: InventoryLevelRepository

  constructor(container: InjectedDependencies) {
    super(container)
    this.inventoryLevelRepository = container.inventoryLevelRepository
  }

  async acquireAdvisoryTransactionLock(
    lockKey: string,
    context: Context = {}
  ): Promise<void> {
    if (typeof this.inventoryLevelRepository?.acquireAdvisoryTransactionLock === "function") {
      await this.inventoryLevelRepository.acquireAdvisoryTransactionLock(
        lockKey,
        context
      )
    }
  }

  async lockInventoryLevelsForUpdate(
    pairs: Array<{ inventory_item_id: string; location_id: string }>,
    context: Context = {}
  ): Promise<LockedInventoryLevelRow[] | null> {
    if (typeof this.inventoryLevelRepository?.lockInventoryLevelsForUpdate === "function") {
      return await this.inventoryLevelRepository.lockInventoryLevelsForUpdate(
        pairs,
        context
      )
    }
    return null
  }

  async atomicIncrementReservedQuantity(
    inventoryItemId: string,
    locationId: string,
    delta: number,
    requiredAvailable: number,
    context: Context = {}
  ): Promise<LockedInventoryLevelRow | null> {
    if (typeof this.inventoryLevelRepository?.atomicIncrementReservedQuantity === "function") {
      return await this.inventoryLevelRepository.atomicIncrementReservedQuantity(
        inventoryItemId,
        locationId,
        delta,
        requiredAvailable,
        context
      )
    }
    return null
  }

  async atomicDeductStockedQuantity(
    inventoryItemId: string,
    locationId: string,
    quantity: number,
    requiredAvailable: number,
    context: Context = {}
  ): Promise<{ row: LockedInventoryLevelRow; quantityBefore: number } | null> {
    if (typeof this.inventoryLevelRepository?.atomicDeductStockedQuantity === "function") {
      return await this.inventoryLevelRepository.atomicDeductStockedQuantity(
        inventoryItemId,
        locationId,
        quantity,
        requiredAvailable,
        context
      )
    }
    return null
  }

  async atomicIncrementStockedQuantity(
    inventoryItemId: string,
    locationId: string,
    quantity: number,
    context: Context = {}
  ): Promise<{ row: LockedInventoryLevelRow; quantityBefore: number } | null> {
    if (typeof this.inventoryLevelRepository?.atomicIncrementStockedQuantity === "function") {
      return await this.inventoryLevelRepository.atomicIncrementStockedQuantity(
        inventoryItemId,
        locationId,
        quantity,
        context
      )
    }
    return null
  }

  async retrieveStockedQuantity(
    inventoryItemId: string,
    locationIds: string[] | string,
    context: Context = {}
  ): Promise<BigNumber> {
    const locationIdArray = Array.isArray(locationIds)
      ? locationIds
      : [locationIds]

    return await this.inventoryLevelRepository.getStockedQuantity(
      inventoryItemId,
      locationIdArray,
      context
    )
  }

  async getAvailableQuantity(
    inventoryItemId: string,
    locationIds: string[] | string,
    context: Context = {}
  ): Promise<BigNumber> {
    const locationIdArray = Array.isArray(locationIds)
      ? locationIds
      : [locationIds]

    return await this.inventoryLevelRepository.getAvailableQuantity(
      inventoryItemId,
      locationIdArray,
      context
    )
  }

  async getReservedQuantity(
    inventoryItemId: string,
    locationIds: string[] | string,
    context: Context = {}
  ) {
    if (!Array.isArray(locationIds)) {
      locationIds = [locationIds]
    }

    return await this.inventoryLevelRepository.getReservedQuantity(
      inventoryItemId,
      locationIds,
      context
    )
  }
}

applyEntityHooks()
