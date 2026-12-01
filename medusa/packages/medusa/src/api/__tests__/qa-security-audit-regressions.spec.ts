import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { normalizePhoneNumber } from "@medusajs/notification-sms"
import { errorHandler } from "../../../../core/framework/src/http/middlewares/error-handler"

const mockAddShippingMethodRun = jest.fn().mockResolvedValue({ result: {} })
const mockUpdateCustomersRun = jest.fn().mockResolvedValue({ result: {} })
const mockDeleteCustomerAddressesRun = jest.fn().mockResolvedValue({ result: {} })
const mockAddTicketMessageRun = jest.fn().mockResolvedValue({
  result: { id: "tktmsg_1", sender_type: "user", message: "ok", metadata: {} },
})

jest.mock("@medusajs/core-flows", () => ({
  ...jest.requireActual("@medusajs/core-flows"),
  addShippingMethodToCartWorkflow: jest.fn(() => ({ run: mockAddShippingMethodRun })),
  updateCustomersWorkflow: jest.fn(() => ({ run: mockUpdateCustomersRun })),
  deleteCustomerAddressesWorkflow: jest.fn(() => ({ run: mockDeleteCustomerAddressesRun })),
  addTicketMessageWorkflow: jest.fn(() => ({ run: mockAddTicketMessageRun })),
}))

import { enforceAdminRbac, formatAdminUser } from "../admin/users/rbac"
import {
  StoreAddCartLineItem,
  StoreUpdateCartLineItem,
} from "../store/carts/validators"
import { GET as getStoreCart } from "../store/carts/[id]/route"
import { POST as addStoreCartShippingMethod } from "../store/carts/[id]/shipping-methods/route"
import { POST as createPaymentCollectionSession } from "../store/payment-collections/[id]/payment-sessions/route"
import { POST as calculateStoreShippingOption } from "../store/shipping-options/[id]/calculate/route"
import { incrementFreeShippingRuleUsage } from "../store/shipping-options/free-shipping"
import {
  computeCartTotalIrr,
  initiateGatewayPayment,
} from "../store/payments/gateway"
import {
  deductInventoryForCompletedOrder,
  restoreInventoryForCanceledOrder,
} from "../store/payments/inventory-deduction"
import { POST as paymentProviderCallback } from "../store/payment-providers/callback/route"
import { GET as storePaymentInquiry } from "../store/payments/[id]/inquiry/route"
import {
  isSkipOtpEnabled,
  memoryOtpAttemptStore,
  memoryOtpStore,
} from "../auth/phone/send-otp/route"
import { POST as verifyOtp } from "../auth/phone/verify/route"
import { POST as refreshAuthToken } from "../auth/token/refresh/route"
import {
  extractClientIp,
  normalizeRateLimitPhone,
} from "../utils/rate-limit"
import { refineIranianAddressPartial } from "../utils/common-validators/common"
import { POST as updateStoreCustomerMe } from "../store/customers/me/route"
import { DELETE as deleteAdminCustomerAddress } from "../admin/customers/[id]/addresses/[address_id]/route"
import { StorePostReturnsReqSchema } from "../store/returns/validators"
import { POST as createStoreReturn } from "../store/returns/route"
import { POST as submitStoreReturnShipment } from "../store/returns/[id]/shipment/route"
import { POST as refundAdminReturn } from "../admin/returns/[id]/refund/route"
import {
  resolveStagedAttachments,
  stageTicketAttachment,
} from "../admin/tickets/helpers"
import { POST as postAdminTicketMessage } from "../admin/tickets/[id]/messages/route"
import { GET as downloadStoreTicketAttachment } from "../store/ticket-attachments/[id]/download/route"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const express = require("express")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const multer = require("multer")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest")

function makeRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    status: jest.fn(function (this: any, code: number) {
      res.statusCode = code
      return res
    }),
    json: jest.fn(function (this: any, payload: any) {
      res.body = payload
      return res
    }),
    redirect: jest.fn(function (this: any, url: string) {
      res.redirectUrl = url
      return res
    }),
    setHeader: jest.fn(function (this: any, k: string, v: string) {
      res.headers[k.toLowerCase()] = v
      return res
    }),
  }
  return res
}

describe("QA & AppSec Audit Regressions (TASK-BE-02..11)", () => {
  const originalEnv = { ...process.env }
  let tempTicketDir = ""

  beforeAll(() => {
    tempTicketDir = fs.mkdtempSync(path.join(os.tmpdir(), "depix-qa-tickets-"))
    process.env.TICKET_ATTACHMENTS_DIR = tempTicketDir
  })

  afterEach(() => {
    jest.clearAllMocks()
    memoryOtpStore.clear()
    memoryOtpAttemptStore.clear()
    process.env.NODE_ENV = originalEnv.NODE_ENV
    if (originalEnv.SKIP_OTP === undefined) delete process.env.SKIP_OTP
    else process.env.SKIP_OTP = originalEnv.SKIP_OTP
    if (originalEnv.APP_URL === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalEnv.APP_URL
    if (originalEnv.ZIBAL_CALLBACK_URL === undefined) delete process.env.ZIBAL_CALLBACK_URL
    else process.env.ZIBAL_CALLBACK_URL = originalEnv.ZIBAL_CALLBACK_URL
    if (originalEnv.ZIBAL_MERCHANT === undefined) delete process.env.ZIBAL_MERCHANT
    else process.env.ZIBAL_MERCHANT = originalEnv.ZIBAL_MERCHANT
  })

  afterAll(() => {
    if (tempTicketDir && fs.existsSync(tempTicketDir)) {
      fs.rmSync(tempTicketDir, { recursive: true, force: true })
    }
    if (originalEnv.TICKET_ATTACHMENTS_DIR === undefined) {
      delete process.env.TICKET_ATTACHMENTS_DIR
    } else {
      process.env.TICKET_ATTACHMENTS_DIR = originalEnv.TICKET_ATTACHMENTS_DIR
    }
  })

  describe("Express 4 Admin RBAC & Upload ErrorHandler Integration", () => {
    const buildRbacApp = (userMap: Record<string, any>, includeUserService = true) => {
      const app = express()
      app.use((req: any, _res: any, next: any) => {
        const actorId = req.headers["x-test-actor-id"]
        if (actorId) {
          req.auth_context = { actor_id: actorId, actor_type: "user" }
        }
        req.scope = {
          resolve: (key: string) => {
            if (key === Modules.USER && includeUserService) {
              return {
                retrieveUser: async (id: string) => userMap[id] ?? null,
              }
            }
            throw new Error(`Missing service ${key}`)
          },
        }
        next()
      })
      app.use("/admin*", enforceAdminRbac as any)
      app.all("/admin/*", (_req: any, res: any) => res.status(200).json({ ok: true }))
      return app
    }

    it("enforces role permissions on real Express /admin* mounts across all roles & edge cases", async () => {
      const users = {
        u_super: { id: "u_super", email: "s@ex.com", metadata: { role: "super_admin", is_active: true } },
        u_admin: { id: "u_admin", email: "a@ex.com", metadata: { role: "admin", is_active: true } },
        u_orders: { id: "u_orders", email: "o@ex.com", metadata: { role: "orders", is_active: true } },
        u_inv: { id: "u_inv", email: "i@ex.com", metadata: { role: "inventory", is_active: true } },
        u_sup: { id: "u_sup", email: "sup@ex.com", metadata: { role: "support", is_active: true } },
        u_blog: { id: "u_blog", email: "b@ex.com", metadata: { role: "blog", is_active: true } },
        u_unset: { id: "u_unset", email: "u@ex.com", metadata: {} },
        u_inactive: { id: "u_inactive", email: "x@ex.com", metadata: { role: "admin", is_active: false } },
      }
      const app = buildRbacApp(users)

      expect(formatAdminUser(users.u_unset).role).toBe("unassigned")
      expect(formatAdminUser(users.u_unset).permissions).toEqual([])

      // /admin/product-categories must require categories:read (not products:read)
      await request(app).get("/admin/product-categories?limit=10").set("x-test-actor-id", "u_inv").expect(200)
      await request(app).get("/admin/product-categories?limit=10").set("x-test-actor-id", "u_orders").expect(403)

      // orders role: allowed orders read/write, denied users & categories
      await request(app).get("/admin/orders").set("x-test-actor-id", "u_orders").expect(200)
      await request(app).post("/admin/orders").set("x-test-actor-id", "u_orders").expect(200)
      await request(app).get("/admin/users").set("x-test-actor-id", "u_orders").expect(403)

      // support & blog roles
      await request(app).get("/admin/tickets").set("x-test-actor-id", "u_sup").expect(200)
      await request(app).post("/admin/orders").set("x-test-actor-id", "u_sup").expect(403)
      await request(app).get("/admin/media").set("x-test-actor-id", "u_blog").expect(200)
      await request(app).get("/admin/orders").set("x-test-actor-id", "u_blog").expect(403)

      // self-profile and rbac/me/permissions allowed for any active admin including unassigned, blocked for deactivated
      await request(app).get("/admin/users/me").set("x-test-actor-id", "u_unset").expect(200)
      await request(app).get("/admin/rbac/me/permissions").set("x-test-actor-id", "u_unset").expect(200)
      await request(app).get("/admin/orders").set("x-test-actor-id", "u_unset").expect(403)
      await request(app).get("/admin/users/me").set("x-test-actor-id", "u_inactive").expect(403)

      // Unknown admin path fails closed for admin role, passes for super_admin
      await request(app).get("/admin/secret-internal-panel").set("x-test-actor-id", "u_admin").expect(403)
      await request(app).get("/admin/secret-internal-panel").set("x-test-actor-id", "u_super").expect(200)

      // NODE_ENV=production fails closed when Modules.USER is missing
      process.env.NODE_ENV = "production"
      const appNoUserSvc = buildRbacApp(users, false)
      await request(appNoUserSvc).get("/admin/orders").set("x-test-actor-id", "u_admin").expect(403)
    })

    it("maps MulterError LIMIT_FILE_SIZE -> 413 payload_too_large and other MulterError -> 400 in framework errorHandler", async () => {
      const app = express()
      const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 100 },
      })
      app.post("/upload", upload.single("file"), (_req: any, res: any) =>
        res.status(200).json({ ok: true })
      )
      app.use(errorHandler())

      const overLimit = await request(app)
        .post("/upload")
        .attach("file", Buffer.alloc(150, 0x41), "big.jpg")
      expect(overLimit.status).toBe(413)
      expect(overLimit.body).toMatchObject({ code: "payload_too_large" })

      const badField = await request(app)
        .post("/upload")
        .attach("wrong_field", Buffer.alloc(10, 0x41), "small.jpg")
      expect(badField.status).toBe(400)
    })
  })

  describe("TASK-BE-02: Integer Quantities, Deduction Error Propagation & Transactional Restore", () => {
    it("rejects fractional, zero, negative, and excessive cart line-item quantities", () => {
      expect(() =>
        StoreAddCartLineItem.parse({ variant_id: "var_1", quantity: 1.5 })
      ).toThrow()
      expect(() =>
        StoreAddCartLineItem.parse({ variant_id: "var_1", quantity: 0 })
      ).toThrow()
      expect(() =>
        StoreAddCartLineItem.parse({ variant_id: "var_1", quantity: 10001 })
      ).toThrow()
      expect(() =>
        StoreUpdateCartLineItem.parse({ quantity: 2.25 })
      ).toThrow()
      expect(StoreUpdateCartLineItem.parse({ quantity: 0 }).quantity).toBe(0)
    })

    it("propagates DB/lookup errors in deductInventoryForCompletedOrder and executes atomicRestoreInventory once for canceled orders", async () => {
      const brokenOrder = {
        id: "ord_err",
        items: [{ id: "li_1", variant_id: "var_1", quantity: 1 }],
      }
      await expect(
        deductInventoryForCompletedOrder(
          {
            resolve: jest.fn((key: string) => {
              if (key === Modules.INVENTORY) {
                return {
                  adjustInventory: jest.fn(),
                  createInventoryTransaction: jest.fn(),
                }
              }
              if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
                return jest.fn().mockRejectedValue(new Error("DB connection lost"))
              }
              return null
            }),
          } as any,
          "ord_err",
          brokenOrder
        )
      ).rejects.toThrow("DB connection lost")

      const atomicRestoreMock = jest.fn().mockResolvedValue({
        already_restored: false,
        restored: true,
        items_restored: 2,
      })
      const restoreScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === Modules.INVENTORY) {
            return {
              listInventoryTransactions: jest.fn().mockResolvedValue([]),
              createInventoryTransaction: jest.fn(),
              atomicRestoreInventory: atomicRestoreMock,
            }
          }
          if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
            return jest.fn().mockResolvedValue([])
          }
          return null
        }),
      }

      await restoreInventoryForCanceledOrder(restoreScope, "ord_cancel_1", "usr_admin")
      expect(atomicRestoreMock).toHaveBeenCalledTimes(1)
      expect(atomicRestoreMock).toHaveBeenCalledWith(
        expect.objectContaining({
          reference_type: "order",
          reference_id: "ord_cancel_1",
          source_sale_reference_id: "ord_cancel_1",
          reason: "cancellation",
          created_by: "usr_admin",
        })
      )
    })
  })

  describe("TASK-BE-03: Callback Auth/Ownership, URL Validation & Live IRR Calculation", () => {
    it("blocks unauthenticated and cross-customer calls to callback & payment inquiry, and rejects unsafe callback_url", async () => {
      await expect(
        paymentProviderCallback(
          { query: {}, body: {}, scope: { resolve: jest.fn() } } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      await expect(
        paymentProviderCallback(
          {
            auth_context: { actor_id: "cust_attacker", actor_type: "customer" },
            query: {},
            body: {
              gateway: "zibal",
              session_id: "ps_1",
              payment_collection_id: "pc_1",
            },
            scope: {
              resolve: jest.fn((key: string) => {
                if (key === Modules.PAYMENT) {
                  return {
                    listPaymentSessions: jest.fn().mockResolvedValue([]),
                  }
                }
                if (key === ContainerRegistrationKeys.QUERY) {
                  return {
                    graph: jest.fn().mockResolvedValue({
                      data: [
                        {
                          id: "pc_1",
                          payment_sessions: [{ id: "ps_1", provider_id: "pp_zibal_zibal" }],
                          cart: { id: "cart_1", customer_id: "cust_victim" },
                        },
                      ],
                    }),
                  }
                }
                return null
              }),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })

      await expect(
        storePaymentInquiry(
          { params: { id: "pay_1" }, auth_context: {}, scope: { resolve: jest.fn() } } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      process.env.APP_URL = "https://shop.depix.ir"
      process.env.PAYMENT_ENV = "production"
      process.env.ZIBAL_MERCHANT = "zibal-qa-merchant"
      process.env.ZIBAL_CALLBACK_URL = "https://shop.depix.ir/api/payment/zibal/callback"
      const gwCart = {
        id: "cart_1",
        customer_id: "cust_1",
        item_subtotal: 100000,
        discount_total: 0,
        tax_total: 0,
        shipping_total: 0,
        items: [{ id: "li_1", quantity: 1, unit_price: 100000 }],
        shipping_methods: [],
        promotions: [],
        metadata: {},
      }
      const gwScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === Modules.CART) {
            return {
              retrieveCart: jest.fn().mockResolvedValue(gwCart),
              updateCarts: jest.fn(),
            }
          }
          if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
            return jest.fn().mockResolvedValue([gwCart])
          }
          return null
        }),
      }

      await expect(
        initiateGatewayPayment(gwScope, {
          cartId: "cart_1",
          customerId: "cust_1",
          provider: "zarinpal",
          callbackUrl: "https://evil.example/steal",
        })
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      await expect(
        initiateGatewayPayment(gwScope, {
          cartId: "cart_1",
          customerId: "cust_1",
          provider: "zarinpal",
          callbackUrl: "javascript:alert(1)",
        })
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      expect(
        computeCartTotalIrr({
          items: [{ id: "li_1", unit_price: 50000, quantity: 2 }],
          discount_total: 20000,
          tax_total: 9000,
          shipping_total: 15000,
        })
      ).toBe(104000)

      expect(
        computeCartTotalIrr({
          items: [{ id: "li_1", unit_price: 100000, quantity: 1, is_tax_inclusive: true }],
          discount_total: 20000,
          tax_total: 9000,
          shipping_total: 15000,
        })
      ).toBe(95000)

      expect(computeCartTotalIrr({ items: [], total: 999999 })).toBe(0)
    })
  })

  describe("TASK-BE-04, BE-05 & BE-09: Cart IDOR, Free Shipping Limits & Protected Shipping Data", () => {
    it("enforces customer ownership across cart GET, shipping-methods, and payment-collections, while allowing guest carts", async () => {
      const ownedCart = { id: "cart_owned", customer_id: "cust_owner", metadata: {} }
      const guestCart = { id: "cart_guest", customer_id: null, metadata: {} }

      const makeCartScope = (cartObj: any) => ({
        resolve: jest.fn((key: string) => {
          if (key === Modules.CART) {
            return { retrieveCart: jest.fn().mockResolvedValue(cartObj) }
          }
          if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
            return jest.fn().mockResolvedValue([cartObj])
          }
          if (key === Modules.FULFILLMENT) {
            return { listShippingOptions: jest.fn().mockResolvedValue([]) }
          }
          return null
        }),
      })

      await expect(
        getStoreCart(
          {
            params: { id: "cart_owned" },
            auth_context: { actor_id: "cust_other", actor_type: "customer" },
            queryConfig: { fields: [] },
            scope: makeCartScope(ownedCart),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })

      await expect(
        getStoreCart(
          {
            params: { id: "cart_owned" },
            auth_context: {},
            queryConfig: { fields: [] },
            scope: makeCartScope(ownedCart),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.UNAUTHORIZED })

      const guestRes = makeRes()
      await getStoreCart(
        {
          params: { id: "cart_guest" },
          auth_context: {},
          queryConfig: { fields: [] },
          scope: makeCartScope(guestCart),
        } as any,
        guestRes
      )
      expect(guestRes.statusCode).toBe(200)

      await expect(
        createPaymentCollectionSession(
          {
            params: { id: "pc_1" },
            auth_context: { actor_id: "cust_attacker", actor_type: "customer" },
            validatedBody: { provider_id: "pp_zibal_zibal" },
            queryConfig: { fields: [] },
            scope: {
              resolve: jest.fn((key: string) => {
                if (key === ContainerRegistrationKeys.QUERY) {
                  return {
                    graph: jest.fn().mockResolvedValue({
                      data: [{ id: "pc_1", cart: { id: "cart_owned", customer_id: "cust_owner" } }],
                    }),
                  }
                }
                return null
              }),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })
    })

    it("strips protected shipping metadata fields from client payload, rejects inactive options in /calculate, and serializes FreeShippingRule usage", async () => {
      const cartRecord = {
        id: "cart_ship",
        customer_id: "cust_1",
        items: [{ id: "li_1", quantity: 1, unit_price: 200000 }],
        shipping_methods: [],
        metadata: {},
      }
      const shipScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === Modules.CART) {
            return {
              retrieveCart: jest.fn().mockResolvedValue(cartRecord),
              updateCarts: jest.fn(),
              addShippingMethods: jest.fn(),
              deleteShippingMethods: jest.fn(),
            }
          }
          if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
            return jest.fn().mockImplementation(async (q: any) => {
              if (JSON.stringify(q).includes("shipping_option")) {
                return [{ id: "so_std", name: "Standard", provider_id: "manual", data: {}, metadata: { is_active: true }, rules: [] }]
              }
              return [cartRecord]
            })
          }
          return null
        }),
      }

      const res = makeRes()
      await addStoreCartShippingMethod(
        {
          params: { id: "cart_ship" },
          auth_context: { actor_id: "cust_1", actor_type: "customer" },
          validatedBody: {
            option_id: "so_std",
            data: {
              to_city_code: 1,
              amount: 0,
              is_free_shipping: true,
              quoted_amount_irr: 0,
              code: "tabriz_courier",
            },
          },
          queryConfig: { fields: [] },
          scope: shipScope,
        } as any,
        res
      )
      expect(mockAddShippingMethodRun).toHaveBeenCalledWith({
        input: expect.objectContaining({
          options: [{ id: "so_std", data: { to_city_code: 1 } }],
        }),
      })

      await expect(
        calculateStoreShippingOption(
          {
            params: { id: "so_disabled" },
            validatedBody: { cart_id: "cart_ship", data: {} },
            queryConfig: { fields: [] },
            scope: {
              resolve: jest.fn(() => ({
                graph: jest.fn().mockResolvedValue({
                  data: [{ id: "so_disabled", metadata: { is_active: false }, rules: [] }],
                }),
              })),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // FreeShippingRule concurrent usage_limit enforcement
      let persistedUsed = 0
      const orderMetaById: Record<string, any> = { ord_1: {}, ord_2: {} }
      const promoSvc = {
        listFreeShippingRules: jest.fn(async () => [
          {
            id: "fsr_1",
            usage_limit: 1,
            used_count: persistedUsed,
            metadata: { usage_limit: 1, used_count: persistedUsed },
          },
        ]),
        updateFreeShippingRules: jest.fn(async (update: any) => {
          persistedUsed = update.used_count
          return update
        }),
      }
      const orderSvc = {
        retrieveOrder: jest.fn(async (id: string) => ({ id, metadata: orderMetaById[id] })),
        updateOrders: jest.fn(async (id: string, data: any) => {
          orderMetaById[id] = data.metadata
        }),
      }
      const fsScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === Modules.PROMOTION) return promoSvc
          if (key === Modules.ORDER) return orderSvc
          return null
        }),
      }
      const results = await Promise.allSettled([
        incrementFreeShippingRuleUsage(fsScope, "ord_1", "fsr_1"),
        incrementFreeShippingRuleUsage(fsScope, "ord_2", "fsr_1"),
      ])
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
      expect(persistedUsed).toBe(1)
    })
  })

  describe("TASK-BE-07: OTP Hardening & IP / Phone Rate-Limit Safety", () => {
    it("disables SKIP_OTP in NODE_ENV=production, normalizes Persian & Arabic-Indic digits equally, and stops XFF spoofing", async () => {
      process.env.NODE_ENV = "production"
      process.env.SKIP_OTP = "true"
      expect(isSkipOtpEnabled()).toBe(false)

      const persian = "۰۹۱۲۳۴۵۶۷۸۹"
      const arabic = "٠٩١٢٣٤٥٦٧٨٩"
      expect(normalizePhoneNumber(persian)).toBe("+989123456789")
      expect(normalizePhoneNumber(arabic)).toBe("+989123456789")
      expect(normalizeRateLimitPhone(persian)).toBe("+989123456789")
      expect(normalizeRateLimitPhone(arabic)).toBe("+989123456789")
      expect(normalizeRateLimitPhone("00989123456789")).toBe("+989123456789")

      // Public direct socket ignores spoofed X-Forwarded-For / X-Real-IP
      expect(
        extractClientIp({
          socket: { remoteAddress: "198.51.100.42" },
          headers: { "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" },
        } as any)
      ).toBe("198.51.100.42")

      // Behind trusted proxy (127.0.0.1), uses X-Real-IP or rightmost X-Forwarded-For
      expect(
        extractClientIp({
          socket: { remoteAddress: "127.0.0.1" },
          headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7" },
        } as any)
      ).toBe("203.0.113.7")
    })

    it("locks out after 5 wrong OTP attempts and blocks concurrent double-redemption", async () => {
      const phone = "+989123334455"
      const cacheKey = `otp:phone:${phone}`
      const verifyScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === ContainerRegistrationKeys.QUERY) {
            return {
              graph: jest.fn().mockResolvedValue({
                data: [{ id: "cust_otp_1", phone, metadata: {} }],
              }),
            }
          }
          if (key === Modules.AUTH) {
            return {
              listAuthIdentities: jest
                .fn()
                .mockResolvedValue([{ id: "ai_1", app_metadata: { customer_id: "cust_otp_1" } }]),
              listAuthMfa: jest.fn().mockResolvedValue([]),
            }
          }
          if (key === ContainerRegistrationKeys.CONFIG_MODULE) {
            return {
              projectConfig: {
                http: { jwtSecret: "qa-test-secret", jwtExpiresIn: "1d", jwtOptions: {} },
              },
            }
          }
          return null
        }),
      }

      memoryOtpStore.set(cacheKey, { code: "54321", expiresAt: Date.now() + 60_000 })
      for (let i = 0; i < 4; i++) {
        await expect(
          verifyOtp({ validatedBody: { phone, code: "00000" }, scope: verifyScope } as any, makeRes())
        ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
      }
      const lockRes = makeRes()
      await verifyOtp({ validatedBody: { phone, code: "00000" }, scope: verifyScope } as any, lockRes)
      expect(lockRes.statusCode).toBe(429)
      expect(memoryOtpStore.has(cacheKey)).toBe(false)

      // Fresh OTP consumed concurrently twice: strictly 1 succeeds, 1 fails
      memoryOtpStore.set(cacheKey, { code: "67890", expiresAt: Date.now() + 60_000 })
      const concurrent = await Promise.allSettled([
        verifyOtp({ validatedBody: { phone, code: "67890" }, scope: verifyScope } as any, makeRes()),
        verifyOtp({ validatedBody: { phone, code: "67890" }, scope: verifyScope } as any, makeRes()),
      ])
      expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      expect(concurrent.filter((r) => r.status === "rejected")).toHaveLength(1)
    })
  })

  describe("TASK-BE-08: Return / RMA State Machine, Refund Caps & Validators", () => {
    it("enforces integer return qty, safe evidence_urls, delivered/paid order eligibility, approved-before-shipment, and cumulative refund cap", async () => {
      expect(() =>
        StorePostReturnsReqSchema.parse({
          order_id: "ord_1",
          items: [{ id: "oi_1", quantity: 1.5 }],
        })
      ).toThrow()

      expect(() =>
        StorePostReturnsReqSchema.parse({
          order_id: "ord_1",
          items: [{ id: "oi_1", quantity: 1 }],
          evidence_urls: ["javascript:alert(1)"],
        })
      ).toThrow()

      // Undelivered order (only has created_at, no delivered_at) must be rejected
      await expect(
        createStoreReturn(
          {
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            validatedBody: {
              order_id: "ord_1",
              items: [{ id: "oi_1", quantity: 1 }],
            },
            scope: {
              resolve: jest.fn((key: string) => {
                if (key === Modules.ORDER) {
                  return {
                    retrieveOrder: jest.fn().mockResolvedValue({
                      id: "ord_1",
                      customer_id: "cust_1",
                      status: "completed",
                      payment_status: "captured",
                      created_at: new Date().toISOString(),
                      fulfillments: [{ delivered_at: null }],
                      items: [{ id: "oi_1", quantity: 2 }],
                    }),
                    listReturns: jest.fn().mockResolvedValue([]),
                  }
                }
                return null
              }),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Customer cannot submit shipment in 'requested' state
      await expect(
        submitStoreReturnShipment(
          {
            params: { id: "ret_1" },
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            validatedBody: { method: "post", tracking_code: "TRK-123" },
            scope: {
              resolve: jest.fn(() => ({
                retrieveReturn: jest.fn().mockResolvedValue({
                  id: "ret_1",
                  metadata: { rma_status: "requested", customer_id: "cust_1" },
                  order: { id: "ord_1", customer_id: "cust_1" },
                }),
              })),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Admin refund enforces cumulative multi-return cap and rejects conflicting duplicate reference_id
      const refundScope = (otherRefunded: number, existingRef?: any): any => ({
        resolve: jest.fn(() => ({
          retrieveReturn: jest.fn().mockResolvedValue({
            id: "ret_2",
            order_id: "ord_1",
            order: { id: "ord_1", total: 100000 },
            metadata: {
              rma_status: existingRef ? "refunded" : "inspected",
              ...(existingRef ? { refund: existingRef } : {}),
            },
          }),
          listReturns: jest.fn().mockResolvedValue([
            { id: "ret_1", metadata: { refund: { amount_irr: otherRefunded, reference_id: "REF-OLD" } } },
          ]),
        })),
      })

      await expect(
        refundAdminReturn(
          {
            params: { id: "ret_2" },
            auth_context: { actor_id: "usr_1", actor_type: "user" },
            validatedBody: { amount_irr: 40000, reference_id: "REF-NEW" },
            scope: refundScope(70000),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      await expect(
        refundAdminReturn(
          {
            params: { id: "ret_2" },
            auth_context: { actor_id: "usr_1", actor_type: "user" },
            validatedBody: { amount_irr: 20000, reference_id: "REF-DUP" },
            scope: refundScope(0, { amount_irr: 10000, reference_id: "REF-DUP" }),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.CONFLICT })
    })
  })

  describe("TASK-BE-10: Account State, Phone Integrity, Address Scope & Iranian Validators", () => {
    it("blocks unverified phone changes and preserves protected is_blocked metadata on metadata:null updates", async () => {
      const custScope: any = {
        resolve: jest.fn((key: string) => {
          if (key === ContainerRegistrationKeys.REMOTE_QUERY) {
            return jest.fn().mockResolvedValue([
              {
                id: "cust_1",
                phone: "+989121112233",
                metadata: { is_blocked: true, blocked_reason: "fraud", note: "clear_me" },
              },
            ])
          }
          return null
        }),
      }

      await expect(
        updateStoreCustomerMe(
          {
            auth_context: { actor_id: "cust_1", actor_type: "customer" },
            validatedBody: { phone: "+989129998877" },
            queryConfig: { fields: [] },
            scope: custScope,
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_ALLOWED })

      const okRes = makeRes()
      await updateStoreCustomerMe(
        {
          auth_context: { actor_id: "cust_1", actor_type: "customer" },
          validatedBody: { metadata: null },
          queryConfig: { fields: [] },
          scope: custScope,
        } as any,
        okRes
      )
      expect(mockUpdateCustomersRun).toHaveBeenCalledWith({
        input: {
          selector: { id: "cust_1" },
          update: {
            metadata: { is_blocked: true, blocked_reason: "fraud" },
          },
        },
      })
    })

    it("blocks token refresh for suspended customers and deactivated admins, scopes admin address DELETE, and rejects null Iranian address fields", async () => {
      const custRefreshRes = makeRes()
      await refreshAuthToken(
        {
          auth_context: {
            actor_id: "cust_blocked",
            actor_type: "customer",
            auth_identity_id: "ai_1",
            auth_provider: "phone",
          },
          scope: {
            resolve: jest.fn((key: string) => {
              if (key === Modules.AUTH) return {}
              if (key === Modules.CUSTOMER) {
                return { retrieveCustomer: jest.fn().mockResolvedValue({ id: "cust_blocked", metadata: { is_blocked: true } }) }
              }
              return null
            }),
          },
        } as any,
        custRefreshRes
      )
      expect(custRefreshRes.statusCode).toBe(403)
      expect(custRefreshRes.body.code).toBe("account_blocked")

      const adminRefreshRes = makeRes()
      await refreshAuthToken(
        {
          auth_context: {
            actor_id: "usr_inactive",
            actor_type: "user",
            auth_identity_id: "ai_2",
            auth_provider: "emailpass",
          },
          scope: {
            resolve: jest.fn((key: string) => {
              if (key === Modules.AUTH) return {}
              if (key === Modules.USER) {
                return { retrieveUser: jest.fn().mockResolvedValue({ id: "usr_inactive", metadata: { is_active: false } }) }
              }
              return null
            }),
          },
        } as any,
        adminRefreshRes
      )
      expect(adminRefreshRes.statusCode).toBe(403)
      expect(adminRefreshRes.body.code).toBe("account_deactivated")

      await expect(
        deleteAdminCustomerAddress(
          {
            params: { id: "cust_a", address_id: "addr_belongs_to_b" },
            scope: {
              resolve: jest.fn(() => jest.fn().mockResolvedValue([])),
            },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })

      const schema = refineIranianAddressPartial(
        require("zod").z.object({
          country_code: require("zod").z.string().optional(),
          postal_code: require("zod").z.string().nullable().optional(),
          phone: require("zod").z.string().nullable().optional(),
        })
      )
      expect(() =>
        schema.parse({ country_code: "ir", postal_code: null, phone: "09123456789" })
      ).toThrow()
      expect(() =>
        schema.parse({ country_code: "ir", postal_code: "1234567890", phone: null })
      ).toThrow()
    })
  })

  describe("TASK-BE-11: Support Attachments Polyglot/MIME Security, Atomic Staging & RBAC", () => {
    it("rejects extension/MIME mismatch, script polyglots, cross-owner attachment ids, raw storage_path, and replay consumption", async () => {
      const validPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ])

      expect(() =>
        stageTicketAttachment({
          originalname: "fake.png",
          mimetype: "image/png",
          size: 4,
          buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), // JPEG magic with .png filename
          owner_id: "usr_1",
          owner_type: "user",
        })
      ).toThrow()

      expect(() =>
        stageTicketAttachment({
          originalname: "polyglot.jpg",
          mimetype: "application/octet-stream",
          size: 40,
          buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("<script>alert(1)</script>")]),
          owner_id: "usr_1",
          owner_type: "user",
        })
      ).toThrow()

      // Stage valid attachment owned by usr_owner
      const staged = stageTicketAttachment({
        originalname: "proof.png",
        mimetype: "image/png",
        size: validPng.length,
        buffer: validPng,
        owner_id: "usr_owner",
        owner_type: "user",
      })

      // Admin messages route blocks raw storage_path
      await expect(
        postAdminTicketMessage(
          {
            params: { id: "tkt_1" },
            auth_context: { actor_id: "usr_owner", actor_type: "user" },
            body: { message: "hi", attachments: [{ storage_path: "/etc/passwd" }] },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })

      // Another actor cannot consume usr_owner's staged attachment
      await expect(
        postAdminTicketMessage(
          {
            params: { id: "tkt_1" },
            auth_context: { actor_id: "usr_other", actor_type: "user" },
            body: { message: "hi", attachment_ids: [staged.attachment_id] },
            scope: { resolve: jest.fn() },
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })

      // Valid owner consumes staged attachment atomically once; second attempt throws NOT_FOUND
      const resolved = resolveStagedAttachments([staged.attachment_id], {
        ownerId: "usr_owner",
        ownerType: "user",
      })
      expect(resolved).toHaveLength(1)
      expect(() =>
        resolveStagedAttachments([staged.attachment_id], {
          ownerId: "usr_owner",
          ownerType: "user",
        })
      ).toThrow()

      // Store ticket-attachment download enforces tickets:read RBAC for admin callers and 404 for missing local binary
      const makeDownloadScope = (role: string, storagePath: string): any => ({
        resolve: jest.fn((key: string) => {
          if (key === Modules.TICKET) {
            return {
              listTicketAttachments: jest.fn().mockResolvedValue([
                {
                  id: "att_1",
                  storage_path: storagePath,
                  original_filename: "proof.png",
                  mime_type: "image/png",
                  file_size: 12,
                  message: { is_internal_note: false, ticket: { id: "tkt_1", user_id: "cust_1" } },
                },
              ]),
            }
          }
          if (key === Modules.USER) {
            return {
              retrieveUser: jest.fn().mockResolvedValue({
                id: "usr_admin",
                metadata: { role, is_active: true },
              }),
            }
          }
          return null
        }),
      })

      await expect(
        downloadStoreTicketAttachment(
          {
            params: { id: "att_1" },
            auth_context: { actor_id: "usr_admin", actor_type: "user" },
            scope: makeDownloadScope("orders", path.join(tempTicketDir, "missing.png")),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.FORBIDDEN })

      await expect(
        downloadStoreTicketAttachment(
          {
            params: { id: "att_1" },
            auth_context: { actor_id: "usr_admin", actor_type: "user" },
            scope: makeDownloadScope("support", path.join(tempTicketDir, "missing.png")),
          } as any,
          makeRes()
        )
      ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND })
    })
  })
})
