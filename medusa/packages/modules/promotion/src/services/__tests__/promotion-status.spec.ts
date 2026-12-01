import { PromotionStatus } from "@medusajs/framework/utils"
import PromotionModuleService, {
  isPromotionActiveForApplication,
} from "../promotion-module"

describe("PromotionModuleService active status and schedule enforcement", () => {
  it("evaluates status, soft-delete, schedule windows, and campaign activity in isPromotionActiveForApplication", () => {
    const now = Date.now()
    expect(
      isPromotionActiveForApplication({ status: PromotionStatus.ACTIVE }, now)
    ).toBe(true)
    expect(
      isPromotionActiveForApplication({ status: PromotionStatus.INACTIVE }, now)
    ).toBe(false)
    expect(
      isPromotionActiveForApplication({ status: PromotionStatus.DRAFT }, now)
    ).toBe(false)
    expect(
      isPromotionActiveForApplication(
        { status: PromotionStatus.ACTIVE, deleted_at: new Date() },
        now
      )
    ).toBe(false)
    expect(
      isPromotionActiveForApplication(
        {
          status: PromotionStatus.ACTIVE,
          metadata: { ends_at: new Date(now - 1000).toISOString() },
        },
        now
      )
    ).toBe(false)
    expect(
      isPromotionActiveForApplication(
        {
          status: PromotionStatus.ACTIVE,
          metadata: { starts_at: new Date(now + 10_000).toISOString() },
        },
        now
      )
    ).toBe(false)
    expect(
      isPromotionActiveForApplication(
        {
          status: PromotionStatus.ACTIVE,
          campaign: { metadata: { is_active: false } },
        },
        now
      )
    ).toBe(false)
  })

  it("filters out inactive, draft, deleted, expired, and inactive-campaign rows in listActivePromotions", async () => {
    const now = Date.now()
    const listMock = jest.fn().mockResolvedValue([
      { id: "p_active", code: "OK", status: PromotionStatus.ACTIVE },
      { id: "p_inactive", code: "OFF", status: PromotionStatus.INACTIVE },
      { id: "p_draft", code: "DR", status: PromotionStatus.DRAFT },
      {
        id: "p_deleted",
        code: "DEL",
        status: PromotionStatus.ACTIVE,
        deleted_at: new Date(),
      },
      {
        id: "p_expired",
        code: "EXP",
        status: PromotionStatus.ACTIVE,
        metadata: { ends_at: new Date(now - 5000).toISOString() },
      },
      {
        id: "p_camp_off",
        code: "COFF",
        status: PromotionStatus.ACTIVE,
        campaign: { metadata: { is_active: false } },
      },
    ])

    const service = new PromotionModuleService(
      {
        baseRepository: {
          serialize: jest.fn(async (data: any) => data),
          getFreshManager: jest.fn(() => ({})),
          transaction: jest.fn(async (cb: any) => cb({})),
        } as any,
        promotionService: { list: listMock } as any,
        applicationMethodService: {} as any,
        promotionRuleService: {} as any,
        promotionRuleValueService: {} as any,
        campaignService: {} as any,
        campaignBudgetService: {} as any,
        campaignBudgetUsageService: {} as any,
      },
      {} as any
    )

    const activePromos = await service.listActivePromotions(
      {},
      {},
      { transactionManager: {} } as any
    )

    expect(listMock).toHaveBeenCalled()
    expect(activePromos.map((p) => p.id)).toEqual(["p_active"])
  })
})

describe("PromotionModuleService metadata usage_limit & product_ids enforcement", () => {
  const buildKnexStub = () => {
    const chain: any = {
      whereIn: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([]),
    }
    const knex: any = jest.fn(() => chain)
    knex.raw = jest.fn().mockResolvedValue({})
    return { knex, chain }
  }

  it("enforces metadata.usage_limit inside transaction and updates used_count in registerUsage", async () => {
    const { knex } = buildKnexStub()
    const promoRow: any = {
      id: "promo_1",
      code: "VIP10",
      status: PromotionStatus.ACTIVE,
      limit: null,
      used: 1,
      metadata: { usage_limit: 2, used_count: 1 },
    }
    const listMock = jest.fn().mockResolvedValue([promoRow])
    const updateMock = jest.fn().mockResolvedValue([])

    const service = new PromotionModuleService(
      {
        baseRepository: {
          serialize: jest.fn(async (data: any) => data),
          getFreshManager: jest.fn(() => ({ getTransactionContext: () => knex })),
          transaction: jest.fn(async (cb: any) =>
            cb({ getTransactionContext: () => knex })
          ),
        } as any,
        promotionService: { list: listMock, update: updateMock } as any,
        applicationMethodService: {} as any,
        promotionRuleService: {} as any,
        promotionRuleValueService: {} as any,
        campaignService: { update: jest.fn() } as any,
        campaignBudgetService: { update: jest.fn() } as any,
        campaignBudgetUsageService: { create: jest.fn() } as any,
      },
      {} as any
    )

    // Without active transaction context, registerUsage must fail explicitly
    await expect(
      service.registerUsage(
        [{ code: "VIP10", amount: 10000 } as any],
        { customer_id: "cust_1" } as any,
        { transactionManager: { getTransactionContext: () => null } } as any
      )
    ).rejects.toThrow(/registerUsage must run inside a transaction/)

    // Within transaction: 1 -> 2 succeeds and syncs both used and metadata.used_count
    await service.registerUsage(
      [{ code: "VIP10", amount: 10000 } as any],
      { customer_id: "cust_1" } as any,
      { transactionManager: { getTransactionContext: () => knex } } as any
    )

    expect(knex.raw).toHaveBeenCalledWith("SET LOCAL lock_timeout = '3s'")
    expect(updateMock).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: "promo_1",
          used: 2,
          metadata: expect.objectContaining({ usage_limit: 2, used_count: 2 }),
        }),
      ],
      expect.any(Object)
    )

    // Next attempt when used == usage_limit throws NOT_ALLOWED
    promoRow.used = 2
    promoRow.metadata.used_count = 2
    await expect(
      service.registerUsage(
        [{ code: "VIP10", amount: 10000 } as any],
        { customer_id: "cust_2" } as any,
        { transactionManager: { getTransactionContext: () => knex } } as any
      )
    ).rejects.toMatchObject({ type: "not_allowed" })
  })

  it("unwraps BigNumber objects for min_purchase_amount and restricts computeActions to metadata.product_ids", async () => {
    const promo = {
      id: "promo_scoped",
      code: "ONLY_P1",
      type: "standard",
      status: PromotionStatus.ACTIVE,
      is_automatic: false,
      metadata: {
        min_purchase_amount: 500000,
        product_ids: ["prod_allowed"],
      },
      rules: [],
      application_method: {
        id: "am_1",
        type: "percentage",
        target_type: "items",
        allocation: "each",
        value: 10,
        currency_code: "irr",
        max_quantity: 10,
        target_rules: [],
      },
    }

    const service = new PromotionModuleService(
      {
        baseRepository: {
          serialize: jest.fn(async (data: any) => data),
          getFreshManager: jest.fn(() => ({})),
          transaction: jest.fn(async (cb: any) => cb({})),
        } as any,
        promotionService: { list: jest.fn().mockResolvedValue([promo]) } as any,
        applicationMethodService: {} as any,
        promotionRuleService: {} as any,
        promotionRuleValueService: {} as any,
        campaignService: {} as any,
        campaignBudgetService: {} as any,
        campaignBudgetUsageService: {} as any,
      },
      {} as any
    )

    // BigNumber { value: "600000", precision: 20 } passes min_purchase_amount=500000,
    // and only item belonging to prod_allowed receives the discount action
    const actions = await service.computeActions(
      ["ONLY_P1"],
      {
        currency_code: "irr",
        items: [
          {
            id: "li_allowed",
            product_id: "prod_allowed",
            quantity: 1,
            subtotal: { value: "400000", precision: 20 } as any,
            unit_price: 400000,
            adjustments: [],
          },
          {
            id: "li_other",
            product_id: "prod_other",
            quantity: 1,
            subtotal: { value: "200000", precision: 20 } as any,
            unit_price: 200000,
            adjustments: [],
          },
        ],
      } as any,
      { prevent_auto_promotions: true },
      { transactionManager: {} } as any
    )

    const addedItemIds = actions
      .filter((a: any) => a.action === "addItemAdjustment")
      .map((a: any) => a.item_id)
    expect(addedItemIds).toEqual(["li_allowed"])
  })
})
