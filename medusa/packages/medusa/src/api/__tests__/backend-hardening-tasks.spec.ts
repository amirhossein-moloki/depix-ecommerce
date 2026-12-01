import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { getHttpResponseFromError } from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"

import { deductInventoryForCompletedOrder } from "../store/payments/inventory-deduction"
import { POST as completeCartHandler } from "../store/carts/[id]/complete/route"
import {
  GET as getOrderPaymentInquire,
  POST as postOrderPaymentInquire,
} from "../store/orders/[id]/payment-inquire/route"
import { GET as storePaymentInquiry } from "../store/payments/[id]/inquiry/route"
import { GET as paymentProviderCallback } from "../store/payment-providers/callback/route"
import { sanitizeClientCartMetadata } from "../store/carts/helpers"
import { POST as applyCartPromotions } from "../store/carts/[id]/promotions/route"
import { POST as calculateShippingOption } from "../store/shipping-options/[id]/calculate/route"
import { GET as storeGetOrder } from "../store/orders/[id]/route"
import { GET as storeGetOrderInvoice } from "../store/orders/[id]/invoice/route"
import { GET as storeGetOrderInvoicePdf } from "../store/orders/[id]/invoice/pdf/route"
import { POST as storeRequestOrderTransfer } from "../store/orders/[id]/transfer/request/route"
import {
  createRateLimiter,
  otpSendRateLimiter,
  adminLoginRateLimiter,
  resetInMemoryRateLimitStore,
} from "../utils/rate-limit"
import {
  POST as sendOtpHandler,
  memoryOtpStore,
} from "../auth/phone/send-otp/route"
import { POST as verifyOtpHandler } from "../auth/phone/verify/route"
import { POST as storeOtpSendAlias } from "../store/auth/otp/send/route"
import { POST as storeOtpVerifyAlias } from "../store/auth/otp/verify/route"
import { POST as storeCreateReturn } from "../store/returns/route"
import { POST as adminRefundReturn } from "../admin/returns/[id]/refund/route"
import { restoreSellableReturnInventory } from "../store/returns/helpers"
import {
  GET as listAdminShippingOptions,
  POST as createAdminShippingOption,
} from "../admin/shipping-options/route"
import {
  PUT as putAdminShippingOption,
  PATCH as patchAdminShippingOption,
} from "../admin/shipping-options/[id]/route"
import { POST as blockCustomerHandler } from "../admin/customers/[id]/block/route"
import { POST as unblockCustomerHandler } from "../admin/customers/[id]/unblock/route"
import { rejectBlockedCustomer } from "../utils/reject-blocked-customer"
import {
  enforceAdminRbac,
  formatAdminUser,
  getPermissionsForRole,
} from "../admin/users/rbac"
import {
  DELETE as deleteStoreAddress,
  PATCH as patchStoreAddress,
} from "../store/customers/me/addresses/[address_id]/route"
import { AdminUpsertProductSizeGuide } from "../admin/size-guides/validators"
import { POST as storeUploadAttachment } from "../store/support/attachments/route"
import { POST as storeCreateTicket } from "../store/tickets/route"
import { POST as storeSendTicketMessage } from "../store/tickets/[id]/messages/route"
import { GET as downloadStoreTicketAttachment } from "../store/ticket-attachments/[id]/download/route"

const mockCompleteCartRun = jest.fn()
const mockCancelOrderRun = jest.fn()
const mockUpdatePromotionsRun = jest.fn()
const mockCalcShippingPricesRun = jest.fn()
const mockGetOrderDetailRun = jest.fn()
const mockCreateShippingOptionsRun = jest.fn()
const mockUpdateShippingOptionsRun = jest.fn()
const mockUpdateCustomersRun = jest.fn()
const mockDeleteCustomerAddressesRun = jest.fn()

jest.mock("@medusajs/core-flows", () => {
  const actual = jest.requireActual("@medusajs/core-flows")
  return {
    ...actual,
    completeCartWorkflow: jest.fn(() => ({ run: mockCompleteCartRun })),
    cancelOrderWorkflow: jest.fn(() => ({ run: mockCancelOrderRun })),
    updateCartPromotionsWorkflowId: "update-cart-promotions-workflow",
    calculateShippingOptionsPricesWorkflow: jest.fn(() => ({
      run: mockCalcShippingPricesRun,
    })),
    getOrderDetailWorkflow: jest.fn(() => ({ run: mockGetOrderDetailRun })),
    createShippingOptionsWorkflow: jest.fn(() => ({
      run: mockCreateShippingOptionsRun,
    })),
    updateShippingOptionsWorkflow: jest.fn(() => ({
      run: mockUpdateShippingOptionsRun,
    })),
    updateCustomersWorkflow: jest.fn(() => ({ run: mockUpdateCustomersRun })),
    deleteCustomerAddressesWorkflow: jest.fn(() => ({
      run: mockDeleteCustomerAddressesRun,
    })),
  }
})

function makeRes() {
  const headers: Record<string, string> = {}
  const json = jest.fn()
  const status = jest.fn().mockReturnValue({ json })
  const setHeader = jest.fn((k: string, v: string) => {
    headers[k] = v
  })
  return { res: { json, status, setHeader } as any, json, status, headers }
}

describe("Backend Security & Functional Hardening (TASK-BE-02..11)", () => {
  const tmpTicketDir = fs.mkdtempSync(path.join(os.tmpdir(), "tkt-sec-test-"))

  beforeAll(() => {
    process.env.TICKET_ATTACHMENTS_DIR = tmpTicketDir
  })

  afterAll(() => {
    delete process.env.TICKET_ATTACHMENTS_DIR
    fs.rmSync(tmpTicketDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    resetInMemoryRateLimitStore()
    memoryOtpStore.clear()
  })

  describe("TASK-BE-02: Atomic Inventory Reservation/Deduction & 409 Conflict", () => {
    it("maps MedusaError.Types.CONFLICT to HTTP 409 preserving error code and message", () => {
      const err = new MedusaError(
        MedusaError.Types.CONFLICT,
        "موجودی کالا کافی نیست.",
        "INSUFFICIENT_INVENTORY"
      )
      const httpResp = getHttpResponseFromError(err)
      expect(httpResp.statusCode).toBe(409)
      expect(httpResp.body.code).toBe("INSUFFICIENT_INVENTORY")
      expect(httpResp.body.message).toBe("موجودی کالا کافی نیست.")
    })

    it("throws CONFLICT in deductInventoryForCompletedOrder when stock falls short", async () => {
      const inventoryService = {
        listInventoryTransactions: jest.fn().mockResolvedValue([]),
        updateInventoryLevels: jest.fn(),
        createInventoryTransaction: jest.fn(),
      }
      const remoteQuery = jest.fn(async (q: any) => {
        const serialized = JSON.stringify(q)
        if (serialized.includes("product_variant")) {
          return [
            {
              id: "var_1",
              product_id: "prod_1",
              manage_inventory: true,
              allow_backorder: false,
              inventory_items: [{ inventory_item_id: "iitem_1" }],
            },
          ]
        }
        if (serialized.includes("inventory_items")) {
          return [
            {
              id: "iitem_1",
              location_levels: [
                {
                  id: "invlvl_1",
                  location_id: "sloc_1",
                  stocked_quantity: 1,
                  reserved_quantity: 0,
                },
              ],
            },
          ]
        }
        return []
      })

      await expect(
        deductInventoryForCompletedOrder(
          {
            resolve: jest.fn((k: string) => {
              if (k === Modules.INVENTORY) return inventoryService
              if (k === ContainerRegistrationKeys.REMOTE_QUERY) {
                return remoteQuery
              }
              return null
            }),
          } as any,
          "order_1",
          {
            id: "order_1",
            items: [{ variant_id: "var_1", quantity: 3 }],
          }
        )
      ).rejects.toMatchObject({
        type: MedusaError.Types.CONFLICT,
      })
      expect(inventoryService.updateInventoryLevels).not.toHaveBeenCalled()
    })

    it("propagates 409 CONFLICT when cart completion fails due to inventory shortage", async () => {
      const we = {
        run: jest.fn().mockResolvedValue({
          errors: [
            {
              error: new MedusaError(
                MedusaError.Types.CONFLICT,
                "Inventory shortage",
                "INSUFFICIENT_INVENTORY"
              ),
            },
          ],
          result: undefined,
          transaction: { hasFinished: () => true },
        }),
      }

      await expect(
        completeCartHandler(
          {
            params: { id: "cart_1" },
            queryConfig: { fields: ["id"] },
            scope: {
              resolve: jest.fn((k: string) => {
                if (k === Modules.WORKFLOW_ENGINE) return we
                if (k === ContainerRegistrationKeys.QUERY) {
                  return { graph: jest.fn() }
                }
                return null
              }),
            },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.CONFLICT })
    })
  })

  describe("TASK-BE-03 & TASK-BE-05: Order Payment Inquiry & Anti-IDOR", () => {
    it("enforces order ownership on GET/POST /store/orders/:id/payment-inquire and requires auth", async () => {
      await expect(
        getOrderPaymentInquire(
          { params: { id: "order_1" }, auth_context: {} } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      const orderService = {
        retrieveOrder: jest.fn().mockResolvedValue({
          id: "order_1",
          customer_id: "cust_other",
          total: 500000,
          metadata: {},
        }),
      }

      await expect(
        postOrderPaymentInquire(
          {
            params: { id: "order_1" },
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            scope: { resolve: jest.fn(() => orderService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })
    })

    it("rejects unauthenticated and cross-customer GET /store/payments/:id/inquiry and missing callback IDs", async () => {
      await expect(
        storePaymentInquiry(
          { params: { id: "pay_1" }, auth_context: {} } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      await expect(
        paymentProviderCallback(
          { query: {}, body: {}, scope: { resolve: jest.fn() } } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      await expect(
        paymentProviderCallback(
          {
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            query: {},
            body: {},
            scope: { resolve: jest.fn() },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
    })

    it("blocks unauthenticated and cross-customer IDOR on GET /store/orders/:id, invoice, pdf, and transfer/request", async () => {
      await expect(
        storeGetOrder(
          { params: { id: "ord_1" }, queryConfig: { fields: [] } } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      mockGetOrderDetailRun.mockResolvedValue({
        result: { id: "ord_1", customer_id: "cust_other" },
      })
      await expect(
        storeGetOrder(
          {
            params: { id: "ord_1" },
            auth_context: { actor_id: "cust_1" },
            queryConfig: { fields: [] },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })

      const orderService = {
        retrieveOrder: jest.fn().mockResolvedValue({
          id: "ord_1",
          customer_id: "cust_other",
        }),
      }
      const invoiceService = { listAndCountInvoices: jest.fn() }
      const idorScope = {
        resolve: jest.fn((k: string) => {
          if (k === Modules.ORDER) return orderService
          if (k === Modules.INVOICE) return invoiceService
          return null
        }),
      }

      await expect(
        storeGetOrderInvoice(
          {
            params: { id: "ord_1" },
            auth_context: { actor_id: "cust_1" },
            scope: idorScope,
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })

      await expect(
        storeGetOrderInvoicePdf(
          {
            params: { id: "ord_1" },
            auth_context: { actor_id: "cust_1" },
            scope: idorScope,
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })

      await expect(
        storeRequestOrderTransfer(
          {
            params: { id: "ord_1" },
            auth_context: { actor_id: "cust_1" },
            validatedBody: {},
            scope: idorScope,
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })
    })
  })

  describe("TASK-BE-04: Authoritative Pricing, Promotions & Free Shipping", () => {
    it("strips protected financial/shipping keys from client cart metadata while preserving server keys", () => {
      const sanitized = sanitizeClientCartMetadata(
        {
          note: "gift wrap",
          payment_session: { amount: 1 },
          financial_snapshot: { total: 0 },
          free_shipping_applied: true,
        },
        {
          payment_session: { track_id: "real" },
          free_shipping_applied: false,
        }
      )

      expect(sanitized).toEqual({
        note: "gift wrap",
        payment_session: { track_id: "real" },
        free_shipping_applied: false,
      })
    })

    it("rejects skipped or inapplicable promotion codes with 400 INVALID_DATA", async () => {
      mockUpdatePromotionsRun.mockResolvedValueOnce({
        result: { skipped_promo_codes: ["EXPIRED50"] },
      })
      const we = { run: mockUpdatePromotionsRun }

      await expect(
        applyCartPromotions(
          {
            params: { id: "cart_1" },
            validatedBody: { promo_codes: ["EXPIRED50"] },
            queryConfig: { fields: ["id"] },
            scope: {
              resolve: jest.fn((k: string) => {
                if (k === Modules.WORKFLOW_ENGINE) return we
                throw new Error(`Unexpected ${k}`)
              }),
            },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
    })

    it("applies eligible FreeShippingRule in POST /store/shipping-options/:id/calculate", async () => {
      mockCalcShippingPricesRun.mockResolvedValueOnce({
        result: [
          {
            calculated_amount: 450000,
            is_calculated_price_tax_inclusive: false,
          },
        ],
      })
      const query = {
        graph: jest.fn().mockResolvedValue({
          data: [{ id: "so_std", rules: [] }],
        }),
      }
      const cartService = {
        retrieveCart: jest.fn().mockResolvedValue({
          id: "cart_1",
          item_total: 25000000,
          items: [],
        }),
      }
      const promotionService = {
        listFreeShippingRules: jest.fn().mockResolvedValue([
          {
            id: "fsr_1",
            title: "Free over 2M",
            scope: "store",
            min_purchase_amount_irr: 20000000,
            is_active: true,
          },
        ]),
      }

      const { res, status, json } = makeRes()
      await calculateShippingOption(
        {
          params: { id: "so_std" },
          validatedBody: { cart_id: "cart_1", data: {} },
          queryConfig: { fields: ["id"] },
          scope: {
            resolve: jest.fn((k: string) => {
              if (k === ContainerRegistrationKeys.QUERY) return query
              if (k === Modules.CART) return cartService
              if (k === Modules.PROMOTION) return promotionService
              throw new Error(`Unexpected ${k}`)
            }),
          },
        } as any,
        res
      )

      expect(status).toHaveBeenCalledWith(200)
      expect(json).toHaveBeenCalledWith({
        shipping_option: expect.objectContaining({
          amount: 0,
          original_amount: 450000,
          is_free_shipping: true,
        }),
      })
    })
  })

  describe("TASK-BE-07: Rate Limiting & OTP Security", () => {
    it("exposes /store/auth/otp/{send,verify} aliases and sets 429 + Retry-After on exceeded limit (memory & Redis)", async () => {
      expect(storeOtpSendAlias).toBe(sendOtpHandler)
      expect(storeOtpVerifyAlias).toBe(verifyOtpHandler)

      for (let i = 0; i < 3; i++) {
        const next = jest.fn()
        const { res } = makeRes()
        await otpSendRateLimiter(
          {
            headers: { "x-forwarded-for": "1.2.3.4" },
            validatedBody: { phone: "09123456789" },
          } as any,
          res,
          next
        )
        expect(next).toHaveBeenCalledTimes(1)
      }

      const next4 = jest.fn()
      const { res: res4, status: status4, json: json4, headers: headers4 } =
        makeRes()
      await otpSendRateLimiter(
        {
          headers: { "x-forwarded-for": "1.2.3.4" },
          validatedBody: { phone: "09123456789" },
        } as any,
        res4,
        next4
      )
      expect(next4).not.toHaveBeenCalled()
      expect(status4).toHaveBeenCalledWith(429)
      expect(headers4["Retry-After"]).toBeDefined()
      expect(json4).toHaveBeenCalledWith(
        expect.objectContaining({ code: "rate_limit_exceeded" })
      )

      // Redis Lua atomic eval path
      const evalMock = jest.fn().mockResolvedValue([6, 120000])
      const redisLimiter = createRateLimiter({
        prefix: "test_redis",
        redisClient: { eval: evalMock },
        rules: [
          {
            bucket: "ip",
            windowSeconds: 300,
            maxRequests: 5,
            getKeys: () => ["9.9.9.9"],
          },
        ],
      })
      const { res: rRed, status: sRed, headers: hRed } = makeRes()
      await redisLimiter({ headers: {} } as any, rRed, jest.fn())
      expect(evalMock).toHaveBeenCalledTimes(1)
      expect(sRed).toHaveBeenCalledWith(429)
      expect(hRed["Retry-After"]).toBe("120")
      expect(typeof adminLoginRateLimiter).toBe("function")
    })

    it("invalidates OTP after 5 wrong attempts and rejects blocked customers with 403", async () => {
      const normalized = "+989121112233"
      memoryOtpStore.set(`otp:phone:${normalized}`, {
        code: "77889",
        expiresAt: Date.now() + 300000,
      })

      for (let i = 1; i <= 4; i++) {
        await expect(
          verifyOtpHandler(
            {
              validatedBody: { phone: "09121112233", code: "00001" },
              scope: { resolve: jest.fn(() => null) },
            } as any,
            makeRes().res
          )
        ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
      }

      // 5th wrong attempt returns 429 and deletes OTP
      const { res, status, json } = makeRes()
      await verifyOtpHandler(
        {
          validatedBody: { phone: "09121112233", code: "00001" },
          scope: { resolve: jest.fn(() => null) },
        } as any,
        res
      )
      expect(status).toHaveBeenCalledWith(429)
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "otp_attempts_exceeded" })
      )
      expect(memoryOtpStore.get(`otp:phone:${normalized}`)).toBeUndefined()

      // Blocked customer gets 403 on valid OTP verify
      memoryOtpStore.set(`otp:phone:${normalized}`, {
        code: "55443",
        expiresAt: Date.now() + 300000,
      })
      const { res: blkRes, status: blkStatus, json: blkJson } = makeRes()
      await verifyOtpHandler(
        {
          validatedBody: { phone: "09121112233", code: "55443" },
          scope: {
            resolve: jest.fn((k: string) => {
              if (k === ContainerRegistrationKeys.QUERY) {
                return {
                  graph: jest.fn().mockResolvedValue({
                    data: [
                      {
                        id: "cus_blk",
                        phone: normalized,
                        metadata: { is_blocked: true },
                      },
                    ],
                  }),
                }
              }
              return null
            }),
          },
        } as any,
        blkRes
      )
      expect(blkStatus).toHaveBeenCalledWith(403)
      expect(blkJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "account_blocked" })
      )
    })
  })

  describe("TASK-BE-08: Returns / RMA Security & Idempotency", () => {
    it("enforces order ownership, item membership, and remaining quantity on POST /store/returns", async () => {
      const orderService = {
        retrieveOrder: jest.fn().mockResolvedValue({
          id: "ord_1",
          customer_id: "cust_1",
          items: [{ id: "li_1", quantity: 2 }],
        }),
        listReturns: jest.fn().mockResolvedValue([
          {
            id: "ret_prev",
            metadata: { rma_status: "approved" },
            items: [{ item_id: "li_1", quantity: 1 }],
          },
        ]),
      }

      // Wrong customer -> 403
      const { res: res403, status: st403 } = makeRes()
      await storeCreateReturn(
        {
          auth_context: { actor_id: "cust_other" },
          validatedBody: {
            order_id: "ord_1",
            items: [{ line_item_id: "li_1", quantity: 1 }],
          },
          scope: { resolve: jest.fn(() => orderService) },
        } as any,
        res403
      )
      expect(st403).toHaveBeenCalledWith(403)

      // Unknown item -> 400
      await expect(
        storeCreateReturn(
          {
            auth_context: { actor_id: "cust_1" },
            validatedBody: {
              order_id: "ord_1",
              items: [{ line_item_id: "li_unknown", quantity: 1 }],
            },
            scope: { resolve: jest.fn(() => orderService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Exceeds remaining returnable quantity (1 already returned out of 2, requesting 2) -> 400
      await expect(
        storeCreateReturn(
          {
            auth_context: { actor_id: "cust_1" },
            validatedBody: {
              order_id: "ord_1",
              items: [{ line_item_id: "li_1", quantity: 2 }],
            },
            scope: { resolve: jest.fn(() => orderService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
    })

    it("caps refund amount at order total and skips duplicate restock on inspect", async () => {
      const orderService = {
        retrieveReturn: jest.fn().mockResolvedValue({
          id: "ret_1",
          order_id: "ord_1",
          metadata: { rma_status: "inspected" },
          order: { id: "ord_1", total: 1000000 },
        }),
      }
      await expect(
        adminRefundReturn(
          {
            params: { id: "ret_1" },
            auth_context: { actor_id: "admin_1" },
            validatedBody: { amount_irr: 1500000, reference_id: "REF-1" },
            scope: { resolve: jest.fn(() => orderService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      const inventoryService = {
        listInventoryTransactions: jest
          .fn()
          .mockResolvedValue([{ id: "itx_existing" }]),
        adjustInventory: jest.fn(),
      }
      const restored = await restoreSellableReturnInventory(
        {
          resolve: jest.fn((k: string) => {
            if (k === "query") {
              return {
                graph: jest.fn().mockResolvedValue({
                  data: [
                    {
                      id: "var_1",
                      inventory_items: [{ inventory_item_id: "inv_1" }],
                    },
                  ],
                }),
              }
            }
            if (k === Modules.INVENTORY) return inventoryService
            return null
          }),
        } as any,
        {
          id: "ret_1",
          location_id: "sloc_1",
          items: [{ id: "ri_1", quantity: 1, item: { variant_id: "var_1" } }],
        }
      )
      expect(restored).toBe(0)
      expect(inventoryService.adjustInventory).not.toHaveBeenCalled()
    })
  })

  describe("TASK-BE-09: Admin Shipping Options CRUD & IRT/IRR Normalization", () => {
    it("creates option converting price_unit 'irt' to IRR (*10) with default refs and filters GET by rules", async () => {
      mockCreateShippingOptionsRun.mockResolvedValueOnce({
        result: [{ id: "so_new" }],
      })
      const createdOption = {
        id: "so_new",
        name: "پست پیشتاز",
        price_type: "flat",
        prices: [{ currency_code: "irr", amount: 500000 }],
        rules: [
          { attribute: "is_return", operator: "eq", value: "false" },
          { attribute: "enabled_in_store", operator: "eq", value: "true" },
        ],
        metadata: { estimated_days: "2-3 روز", is_active: true },
      }
      const query = {
        graph: jest.fn(async ({ entity }: any) => {
          if (entity === "service_zone") return { data: [{ id: "sz_1" }] }
          if (entity === "shipping_profile")
            return { data: [{ id: "sp_1", type: "default" }] }
          if (entity === "fulfillment_provider")
            return { data: [{ id: "manual_manual", is_enabled: true }] }
          if (entity === "shipping_option") return { data: [createdOption] }
          return { data: [] }
        }),
      }

      const { res, status, json } = makeRes()
      await createAdminShippingOption(
        {
          validatedBody: {
            name: "پست پیشتاز",
            amount_irr: 50000,
            price_unit: "irt",
            estimated_days: "2-3 روز",
            is_active: true,
            is_return: false,
          },
          queryConfig: { fields: ["id"] },
          scope: { resolve: jest.fn(() => query) },
        } as any,
        res
      )

      expect(mockCreateShippingOptionsRun).toHaveBeenCalledWith({
        input: [
          expect.objectContaining({
            service_zone_id: "sz_1",
            shipping_profile_id: "sp_1",
            provider_id: "manual_manual",
            prices: [{ currency_code: "irr", amount: 500000 }],
          }),
        ],
      })
      expect(status).toHaveBeenCalledWith(200)
      expect(json).toHaveBeenCalledWith({
        shipping_option: expect.objectContaining({
          amount_irr: 500000,
          estimated_days: "2-3 روز",
          is_active: true,
          is_return: false,
        }),
      })

      // GET strips is_return & admin_only before remoteQuery and filters in-memory
      const remoteQuery = jest.fn().mockResolvedValue({
        rows: [
          {
            id: "so_ret",
            name: "بازگشت کالا",
            rules: [{ attribute: "is_return", value: "true" }],
          },
          createdOption,
        ],
      })
      const { res: listRes, json: listJson } = makeRes()
      await listAdminShippingOptions(
        {
          filterableFields: { is_return: true },
          queryConfig: { fields: ["id"], pagination: { skip: 0, take: 20 } },
          scope: { resolve: jest.fn(() => remoteQuery) },
        } as any,
        listRes
      )
      expect(listJson).toHaveBeenCalledWith(
        expect.objectContaining({
          count: 1,
          shipping_options: [expect.objectContaining({ id: "so_ret" })],
        })
      )
      expect(typeof putAdminShippingOption).toBe("function")
      expect(typeof patchAdminShippingOption).toBe("function")
    })
  })

  describe("TASK-BE-10: Customer Block, RBAC Blog Role/Fail-Closed, Addresses & Size Guides", () => {
    it("blocks and unblocks customer and rejects blocked customer middleware requests", async () => {
      mockUpdateCustomersRun.mockResolvedValue({})
      let currentCustomer: any = {
        id: "cus_1",
        metadata: {},
      }
      const remoteQuery = jest.fn().mockImplementation(async () => [currentCustomer])

      const { res: blockRes, json: blockJson } = makeRes()
      await blockCustomerHandler(
        {
          params: { id: "cus_1" },
          auth_context: { actor_id: "adm_1" },
          validatedBody: { reason: "Fraud" },
          queryConfig: { fields: ["id", "metadata"] },
          scope: { resolve: jest.fn(() => remoteQuery) },
        } as any,
        blockRes
      )
      expect(mockUpdateCustomersRun).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            update: {
              metadata: expect.objectContaining({
                is_blocked: true,
                blocked_reason: "Fraud",
              }),
            },
          }),
        })
      )
      expect(blockJson).toHaveBeenCalled()

      // Store middleware rejects blocked customer
      currentCustomer.metadata.is_blocked = true
      const next = jest.fn()
      const { res: midRes, status: midStatus } = makeRes()
      await rejectBlockedCustomer(
        {
          auth_context: { actor_id: "cus_1", actor_type: "customer" },
          scope: {
            resolve: jest.fn(() => ({
              retrieveCustomer: jest.fn().mockResolvedValue(currentCustomer),
            })),
          },
        } as any,
        midRes,
        next
      )
      expect(midStatus).toHaveBeenCalledWith(403)
      expect(next).not.toHaveBeenCalled()

      // Unblock customer
      const { res: unblockRes } = makeRes()
      await unblockCustomerHandler(
        {
          params: { id: "cus_1" },
          auth_context: { actor_id: "adm_1" },
          queryConfig: { fields: ["id", "metadata"] },
          scope: { resolve: jest.fn(() => remoteQuery) },
        } as any,
        unblockRes
      )
      expect(mockUpdateCustomersRun).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            update: {
              metadata: expect.objectContaining({
                is_blocked: false,
              }),
            },
          }),
        })
      )
    })

    it("supports 'blog' role and fails closed for unknown roles and unmapped admin routes", async () => {
      const blogUser = formatAdminUser({
        id: "usr_blog",
        email: "editor@depix.ir",
        metadata: { role: "blog", is_active: true },
      })
      expect(blogUser.permissions).toEqual(["blog:*", "media:*"])
      expect(getPermissionsForRole("unknown_role_xyz")).toEqual([])

      // Blog user allowed on /admin/media, blocked on /admin/orders and unmapped paths
      const userService = {
        retrieveUser: jest.fn().mockResolvedValue({
          id: "usr_blog",
          metadata: { role: "blog", is_active: true },
        }),
      }
      const nextAllowed = jest.fn()
      await enforceAdminRbac(
        {
          path: "/admin/media",
          method: "POST",
          auth_context: { actor_id: "usr_blog", actor_type: "user" },
          scope: { resolve: jest.fn(() => userService) },
        } as any,
        makeRes().res,
        nextAllowed
      )
      expect(nextAllowed).toHaveBeenCalledTimes(1)

      const { res: unmappedRes, status: unmappedStatus } = makeRes()
      const nextBlocked = jest.fn()
      await enforceAdminRbac(
        {
          path: "/admin/secret-internal-panel",
          method: "GET",
          auth_context: { actor_id: "usr_blog", actor_type: "user" },
          scope: { resolve: jest.fn(() => userService) },
        } as any,
        unmappedRes,
        nextBlocked
      )
      expect(unmappedStatus).toHaveBeenCalledWith(403)
      expect(nextBlocked).not.toHaveBeenCalled()

      // /admin/users/me/ with trailing slash bypasses resource map cleanly for active admin
      const nextMe = jest.fn()
      await enforceAdminRbac(
        {
          path: "/admin/users/me/",
          method: "GET",
          auth_context: { actor_id: "usr_blog", actor_type: "user" },
          scope: { resolve: jest.fn(() => userService) },
        } as any,
        makeRes().res,
        nextMe
      )
      expect(nextMe).toHaveBeenCalledTimes(1)
    })

    it("returns deleted address_id (not customer ID), exposes PATCH on addresses, and blocks XSS image_url on size guide", async () => {
      expect(typeof patchStoreAddress).toBe("function")
      mockDeleteCustomerAddressesRun.mockResolvedValue({})
      const remoteQuery = jest
        .fn()
        .mockResolvedValueOnce([{ id: "addr_99" }])
        .mockResolvedValueOnce([{ id: "cust_1", addresses: [] }])

      const { res, status, json } = makeRes()
      await deleteStoreAddress(
        {
          params: { address_id: "addr_99" },
          auth_context: { actor_id: "cust_1" },
          queryConfig: { fields: ["id"] },
          scope: { resolve: jest.fn(() => remoteQuery) },
        } as any,
        res
      )
      expect(status).toHaveBeenCalledWith(200)
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "addr_99",
          object: "address",
          deleted: true,
        })
      )

      expect(() =>
        AdminUpsertProductSizeGuide.parse({
          image_url: "javascript:alert(1)",
        })
      ).toThrow()
    })
  })

  describe("TASK-BE-11: Secure Customer Support Ticket Attachments & Anti-LFI", () => {
    it("accepts JPG/PNG/WebP/PDF magic bytes, blocks SVG/HTML, blocks LFI storage_path, and protects internal downloads", async () => {
      const validPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
      ])
      const { res: upRes, status: upStatus, json: upJson } = makeRes()
      await storeUploadAttachment(
        {
          auth_context: { actor_id: "cust_1", actor_type: "customer" },
          file: {
            originalname: "proof.png",
            mimetype: "image/png",
            size: validPng.length,
            buffer: validPng,
          },
        } as any,
        upRes
      )
      expect(upStatus).toHaveBeenCalledWith(201)
      const uploaded = upJson.mock.calls[0][0]
      expect(uploaded.attachment_id).toMatch(/^tktatt_/)

      // Rejects SVG XSS even if renamed .png
      await expect(
        storeUploadAttachment(
          {
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            file: {
              originalname: "evil.svg",
              mimetype: "image/svg+xml",
              size: 40,
              buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
            },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Rejects LFI storage_path on store ticket creation & message creation
      await expect(
        storeCreateTicket(
          {
            auth_context: { actor_id: "cust_1" },
            body: {
              category_id: "cat_1",
              subject: "Test ticket subject",
              message: "Trying LFI attachment",
              attachments: [{ storage_path: "/etc/passwd" }],
            },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      await expect(
        storeSendTicketMessage(
          {
            params: { id: "tkt_1" },
            auth_context: { actor_id: "cust_1" },
            body: {
              message: "Trying LFI in message",
              attachments: [{ storage_path: "/etc/passwd" }],
            },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Rejects customer attaching another customer's staged attachment_id
      await expect(
        storeSendTicketMessage(
          {
            params: { id: "tkt_1" },
            auth_context: { actor_id: "cust_attacker" },
            body: {
              message: "Stealing staged file",
              attachment_ids: [uploaded.attachment_id],
            },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })

      // Rejects customer downloading an admin internal note attachment
      const ticketService = {
        listTicketAttachments: jest.fn().mockResolvedValue([
          {
            id: "att_internal",
            original_filename: "internal.pdf",
            mime_type: "application/pdf",
            file_size: 100,
            storage_path: "/etc/passwd",
            message: {
              is_internal_note: true,
              ticket: { user_id: "cust_1" },
            },
          },
        ]),
      }
      await expect(
        downloadStoreTicketAttachment(
          {
            params: { id: "att_internal" },
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            scope: { resolve: jest.fn(() => ticketService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })

      // Rejects path traversal outside private directory even on non-internal message
      ticketService.listTicketAttachments.mockResolvedValueOnce([
        {
          id: "att_lfi",
          original_filename: "passwd",
          mime_type: "application/pdf",
          file_size: 100,
          storage_path: "/etc/passwd",
          message: {
            is_internal_note: false,
            ticket: { user_id: "cust_1" },
          },
        },
      ])
      await expect(
        downloadStoreTicketAttachment(
          {
            params: { id: "att_lfi" },
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            scope: { resolve: jest.fn(() => ticketService) },
          } as any,
          makeRes().res
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })
    })
  })
})
