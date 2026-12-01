import { MedusaContainer } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import { StoreSettingsService } from "../../../../admin/settings/services/store-settings-service"

export const DEFAULT_POSTEX_QUOTES_URL =
  "https://api.postex.ir/api/v1/shipping/quotes"
export const DEFAULT_POSTEX_BOXES_URL =
  "https://api.postex.ir/api/v1/common/boxes"
export const POSTEX_BOXES_CACHE_TTL_MS = 60 * 60 * 1000
export const DEFAULT_TABRIZ_CITY_CODE = 74
export const TABRIZ_CITY_CODES = new Set([74, 128])
export const DEFAULT_ITEM_WEIGHT_GRAMS = 500
export const MIN_POSTEX_WEIGHT_GRAMS = 250
export const MIN_POSTEX_VALUE_IRR = 100_000
export const DEFAULT_ITEM_LENGTH_CM = 20
export const DEFAULT_ITEM_WIDTH_CM = 15
export const DEFAULT_ITEM_HEIGHT_CM = 10
export const DEFAULT_POSTEX_COLLECTION_TYPE = "courier_drop_off"
export const DEFAULT_POSTEX_SERVICE_TYPE = "EXPRESS"
export const TABRIZ_COURIER_NOTE =
  "هزینه ارسال متغیر - پرداخت در محل توسط مشتری"

export interface PostexBox {
  id: number
  box_type_name?: string
  length: number
  width: number
  height: number
}

export const FALLBACK_POSTEX_BOXES: PostexBox[] = [
  { id: 1, box_type_name: "پاکت نامه A5 (22×11)", length: 22, width: 11, height: 2 },
  { id: 2, box_type_name: "پاکت نامه A4 (31×22)", length: 31, width: 22, height: 2 },
  { id: 3, box_type_name: "پاکت نامه A3 (30×45)", length: 45, width: 30, height: 2 },
  { id: 4, box_type_name: "جعبه سایز 1 (10*10*15)", length: 10, width: 10, height: 15 },
  { id: 5, box_type_name: "جعبه سایز 2 (10*15*20)", length: 15, width: 10, height: 20 },
  { id: 6, box_type_name: "جعبه سایز 3 (15*20*20)", length: 20, width: 15, height: 20 },
  { id: 7, box_type_name: "جعبه سایز 4 (20*20*30)", length: 20, width: 20, height: 30 },
  { id: 8, box_type_name: "جعبه سایز 5 (20*25*35)", length: 25, width: 25, height: 35 },
  { id: 9, box_type_name: "جعبه سایز 6 (20*25*45)", length: 25, width: 20, height: 45 },
  { id: 10, box_type_name: "جعبه سایز 7 (25*30*40)", length: 30, width: 25, height: 40 },
  { id: 11, box_type_name: "جعبه سایز 8 (30*40*45)", length: 40, width: 30, height: 45 },
  { id: 12, box_type_name: "جعبه سایز 9 (35*45*55)", length: 45, width: 35, height: 50 },
  { id: 13, box_type_name: "جعبه سایز بزرگتر از 9", length: 0, width: 0, height: 0 },
]

export interface CartParcelProperties {
  totalWeightGrams: number
  totalValueIrr: number
  lengthCm: number
  widthCm: number
  heightCm: number
}

export interface PostexQuoteLogger {
  warn?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

export interface PostexQuoteParams {
  fromCityCode?: number
  toCityCode: number
  totalWeightGrams: number
  totalValueIrr: number
  lengthCm?: number
  widthCm?: number
  heightCm?: number
  courierCode?: string
  serviceType?: string | null
  boxSizeId?: number
  customParcelId?: string
  logger?: PostexQuoteLogger
}

export interface PostexQuoteResult {
  priceIrr: number
  boxTypeId: number
  courierCode: string
  serviceType?: string
}

let cachedBoxes: { boxes: PostexBox[]; expiresAt: number } | null = null

export function resetPostexBoxesCache(): void {
  cachedBoxes = null
}

/**
 * Parses a strictly positive integer (number or numeric string), returning undefined otherwise.
 */
export function parsePositiveInt(value: unknown): number | undefined {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean"
  ) {
    return undefined
  }
  if (typeof value === "string" && value.trim().length === 0) {
    return undefined
  }
  const num = Number(value)
  if (!Number.isInteger(num) || num <= 0) {
    return undefined
  }
  return num
}

function firstPositiveFinite(...values: unknown[]): number | undefined {
  for (const val of values) {
    if (val === undefined || val === null || val === "") {
      continue
    }
    const num = Number(val)
    if (Number.isFinite(num) && num > 0) {
      return num
    }
  }
  return undefined
}

export function resolvePostexLogger(
  scope?: MedusaContainer | null
): PostexQuoteLogger | undefined {
  if (!scope || typeof scope.resolve !== "function") {
    return undefined
  }
  try {
    const resolved = scope.resolve<any>(ContainerRegistrationKeys.LOGGER)
    if (resolved && (typeof resolved.warn === "function" || typeof resolved.error === "function")) {
      return resolved
    }
  } catch {
    // Logger may not be registered in minimal unit tests
  }
  return undefined
}

function safeLogPostex(
  logger: PostexQuoteLogger | undefined,
  level: "warn" | "error",
  message: string
): void {
  try {
    if (level === "warn" && typeof logger?.warn === "function") {
      logger.warn(message)
      return
    }
    if (level === "error" && typeof logger?.error === "function") {
      logger.error(message)
      return
    }
    if (typeof logger?.warn === "function") {
      logger.warn(message)
      return
    }
    if (typeof logger?.error === "function") {
      logger.error(message)
      return
    }
  } catch {
    // Fall back to console if custom logger throws
  }
  if (level === "error") {
    console.error(message)
  } else {
    console.warn(message)
  }
}

/**
 * Resolves the origin city code from the store's default shipping address (postexCityCode),
 * falling back to POSTEX_ORIGIN_CITY_CODE or DEFAULT_TABRIZ_CITY_CODE.
 */
export async function resolveOriginPostexCityCode(
  scope: MedusaContainer
): Promise<number> {
  try {
    const settingsService = new StoreSettingsService(scope)
    const snapshot = await settingsService.getShippingAddressSnapshot()
    const code = parsePositiveInt(
      snapshot?.postexCityCode ?? snapshot?.postex_city_code
    )
    if (code !== undefined) {
      return code
    }
  } catch {
    // Store module may be absent in isolated unit tests
  }

  return (
    parsePositiveInt(process.env.POSTEX_ORIGIN_CITY_CODE) ??
    DEFAULT_TABRIZ_CITY_CODE
  )
}

/**
 * Computes normalized integer parcel weight (in grams, min 250g), dimensions (in cm),
 * and declared value (in IRR, min 100,000 IRR) from cart items.
 */
export function computeCartWeightAndValue(cart: any): CartParcelProperties {
  const items = Array.isArray(cart?.items) ? cart.items : []
  let totalWeight = 0
  let totalValue = 0
  let maxLength = 0
  let maxWidth = 0
  let stackedHeight = 0

  for (const item of items) {
    const rawQty = Number(item?.quantity ?? 1)
    const qty = Number.isFinite(rawQty) && rawQty >= 1 ? Math.round(rawQty) : 1

    const unitWeight =
      firstPositiveFinite(item?.variant?.weight, item?.product?.weight) ??
      DEFAULT_ITEM_WEIGHT_GRAMS
    const unitPrice = firstPositiveFinite(item?.unit_price) ?? 0

    const rawL =
      firstPositiveFinite(item?.variant?.length, item?.product?.length) ??
      DEFAULT_ITEM_LENGTH_CM
    const rawW =
      firstPositiveFinite(item?.variant?.width, item?.product?.width) ??
      DEFAULT_ITEM_WIDTH_CM
    const rawH =
      firstPositiveFinite(item?.variant?.height, item?.product?.height) ??
      DEFAULT_ITEM_HEIGHT_CM

    // Sort item dimensions descending so stacked height minimizes volume
    const [dimL, dimW, dimH] = [rawL, rawW, rawH].sort((a, b) => b - a)
    maxLength = Math.max(maxLength, dimL)
    maxWidth = Math.max(maxWidth, dimW)
    stackedHeight += dimH * qty

    totalWeight += unitWeight * qty
    totalValue += unitPrice * qty
  }

  if (totalValue <= 0) {
    const subtotalCandidate = firstPositiveFinite(
      cart?.item_subtotal,
      cart?.subtotal
    )
    totalValue = subtotalCandidate ?? 0
  }

  return {
    totalWeightGrams: Math.max(
      MIN_POSTEX_WEIGHT_GRAMS,
      Math.round(totalWeight || DEFAULT_ITEM_WEIGHT_GRAMS)
    ),
    totalValueIrr: Math.max(MIN_POSTEX_VALUE_IRR, Math.round(totalValue)),
    lengthCm: Math.max(1, Math.ceil(maxLength || DEFAULT_ITEM_LENGTH_CM)),
    widthCm: Math.max(1, Math.ceil(maxWidth || DEFAULT_ITEM_WIDTH_CM)),
    heightCm: Math.max(1, Math.ceil(stackedHeight || DEFAULT_ITEM_HEIGHT_CM)),
  }
}

/**
 * Hydrates variant/product physical dimensions & weights from the Product module
 * (with Query graph fallback) before aggregating cart parcel properties.
 */
export async function resolveCartParcelProperties(
  scope: MedusaContainer | null | undefined,
  cart: any
): Promise<CartParcelProperties> {
  const items = Array.isArray(cart?.items) ? cart.items : []
  if (!scope || typeof scope.resolve !== "function" || items.length === 0) {
    return computeCartWeightAndValue(cart)
  }

  const missingVariantIds = new Set<string>()
  const missingProductIds = new Set<string>()

  for (const item of items) {
    const hasWeight =
      firstPositiveFinite(item?.variant?.weight, item?.product?.weight) !==
      undefined
    const hasAllDims =
      firstPositiveFinite(item?.variant?.length, item?.product?.length) !==
        undefined &&
      firstPositiveFinite(item?.variant?.width, item?.product?.width) !==
        undefined &&
      firstPositiveFinite(item?.variant?.height, item?.product?.height) !==
        undefined

    if (!hasWeight || !hasAllDims) {
      if (typeof item?.variant_id === "string" && item.variant_id.trim()) {
        missingVariantIds.add(item.variant_id)
      }
      if (typeof item?.product_id === "string" && item.product_id.trim()) {
        missingProductIds.add(item.product_id)
      }
    }
  }

  if (missingVariantIds.size === 0 && missingProductIds.size === 0) {
    return computeCartWeightAndValue(cart)
  }

  const variantById = new Map<string, any>()
  const productById = new Map<string, any>()

  let resolvedViaProductModule = false
  try {
    const productService = scope.resolve<any>(Modules.PRODUCT)
    if (productService) {
      if (
        missingVariantIds.size > 0 &&
        typeof productService.listProductVariants === "function"
      ) {
        const variants = await productService
          .listProductVariants(
            { id: Array.from(missingVariantIds) },
            { select: ["id", "weight", "length", "width", "height", "product_id"] }
          )
          .catch(() => [])
        for (const v of variants ?? []) {
          if (v?.id) {
            variantById.set(String(v.id), v)
            if (typeof v.product_id === "string" && v.product_id.trim()) {
              missingProductIds.add(v.product_id)
            }
          }
        }
        resolvedViaProductModule = true
      }

      if (
        missingProductIds.size > 0 &&
        typeof productService.listProducts === "function"
      ) {
        const products = await productService
          .listProducts(
            { id: Array.from(missingProductIds) },
            { select: ["id", "weight", "length", "width", "height"] }
          )
          .catch(() => [])
        for (const p of products ?? []) {
          if (p?.id) {
            productById.set(String(p.id), p)
          }
        }
        resolvedViaProductModule = true
      }
    }
  } catch {
    // Fallback to ContainerRegistrationKeys.QUERY below
  }

  if (!resolvedViaProductModule && missingVariantIds.size > 0) {
    try {
      const query = scope.resolve<any>(ContainerRegistrationKeys.QUERY)
      if (typeof query?.graph === "function") {
        const result = await query
          .graph({
            entity: "product_variant",
            fields: [
              "id",
              "weight",
              "length",
              "width",
              "height",
              "product.id",
              "product.weight",
              "product.length",
              "product.width",
              "product.height",
            ],
            filters: { id: Array.from(missingVariantIds) },
          })
          .catch(() => null)
        for (const row of result?.data ?? []) {
          if (row?.id) {
            variantById.set(String(row.id), row)
          }
          if (row?.product?.id) {
            productById.set(String(row.product.id), row.product)
          }
        }
      }
    } catch {
      // Query layer optional in isolated unit tests
    }
  }

  if (variantById.size === 0 && productById.size === 0) {
    return computeCartWeightAndValue(cart)
  }

  const hydratedItems = items.map((item: any) => {
    const dbVariant = item?.variant_id
      ? variantById.get(String(item.variant_id))
      : undefined
    const productKey =
      item?.product_id ?? dbVariant?.product_id ?? dbVariant?.product?.id
    const dbProduct =
      (productKey ? productById.get(String(productKey)) : undefined) ??
      dbVariant?.product

    if (!dbVariant && !dbProduct) {
      return item
    }

    return {
      ...item,
      variant: {
        ...(dbVariant ?? {}),
        ...(item?.variant ?? {}),
      },
      product: {
        ...(dbProduct ?? {}),
        ...(item?.product ?? {}),
      },
    }
  })

  return computeCartWeightAndValue({
    ...cart,
    items: hydratedItems,
  })
}

function resolvePostexBoxesUrl(apiUrl: string): string {
  if (process.env.POSTEX_BOXES_URL) {
    return process.env.POSTEX_BOXES_URL
  }
  try {
    return `${new URL(apiUrl).origin}/api/v1/common/boxes`
  } catch {
    return DEFAULT_POSTEX_BOXES_URL
  }
}

function parseBoxesPayload(payload: any): PostexBox[] | null {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.Data)
        ? payload.Data
        : Array.isArray(payload?.boxes)
          ? payload.boxes
          : null
  if (!rawList) {
    return null
  }

  const valid: PostexBox[] = []
  for (const entry of rawList) {
    const id = parsePositiveInt(entry?.id ?? entry?.Id)
    const length = Number(entry?.length ?? entry?.Length)
    const width = Number(entry?.width ?? entry?.Width)
    const height = Number(entry?.height ?? entry?.Height)
    const boxTypeName = entry?.box_type_name ?? entry?.BoxTypeName
    if (
      id !== undefined &&
      Number.isFinite(length) &&
      length >= 0 &&
      Number.isFinite(width) &&
      width >= 0 &&
      Number.isFinite(height) &&
      height >= 0
    ) {
      valid.push({
        id,
        box_type_name:
          typeof boxTypeName === "string" ? boxTypeName : undefined,
        length,
        width,
        height,
      })
    }
  }

  return valid.length > 0 ? valid : null
}

async function getPostexBoxes(
  apiUrl: string,
  apiKey?: string,
  logger?: PostexQuoteLogger
): Promise<PostexBox[]> {
  const now = Date.now()
  if (cachedBoxes && cachedBoxes.expiresAt > now) {
    return cachedBoxes.boxes
  }

  const boxesUrl = resolvePostexBoxesUrl(apiUrl)
  const headers: Record<string, string> = {}
  if (apiKey) {
    headers["x-api-key"] = apiKey
  }

  try {
    const signal =
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(10000)
        : undefined
    const response = await fetch(boxesUrl, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    })

    if (!response?.ok) {
      const errorText = await readResponseBody(response)
      safeLogPostex(
        logger,
        "warn",
        `[Postex] GET ${boxesUrl} failed with status ${response?.status}: ${errorText}`
      )
      return FALLBACK_POSTEX_BOXES
    }

    const payload = await response.json().catch(() => null)
    const boxes = parseBoxesPayload(payload)
    if (!boxes) {
      return FALLBACK_POSTEX_BOXES
    }

    cachedBoxes = {
      boxes,
      expiresAt: now + POSTEX_BOXES_CACHE_TTL_MS,
    }
    return boxes
  } catch (err: any) {
    safeLogPostex(
      logger,
      "warn",
      `[Postex] Failed to fetch ${boxesUrl}; using fallback box catalog: ${err?.message ?? err}`
    )
    return FALLBACK_POSTEX_BOXES
  }
}

/**
 * Selects the smallest standard Postex box fitting the parcel dimensions and weight,
 * falling back to the oversize box (`id: 13`) if no standard box fits.
 */
export function selectBestPostexBoxTypeId(
  boxes: PostexBox[],
  dims: {
    lengthCm: number
    widthCm: number
    heightCm: number
    totalWeightGrams: number
  }
): number {
  const [p0, p1, p2] = [dims.lengthCm, dims.widthCm, dims.heightCm].sort(
    (a, b) => a - b
  )

  const candidates = boxes
    .map((box) => {
      const [b0, b1, b2] = [box.length, box.width, box.height].sort(
        (a, b) => a - b
      )
      return { box, b0, b1, b2 }
    })
    .filter(({ b0, b1, b2 }) => {
      if (b0 <= 0 || b1 <= 0 || b2 <= 0) {
        return false
      }
      // Envelopes (height <= 2 cm) cannot be used for parcels above 500g
      if (dims.totalWeightGrams > 500 && b0 <= 2) {
        return false
      }
      return p0 <= b0 && p1 <= b1 && p2 <= b2
    })
    .sort((a, b) => {
      const volDiff = a.b0 * a.b1 * a.b2 - b.b0 * b.b1 * b.b2
      return volDiff !== 0 ? volDiff : a.box.id - b.box.id
    })

  if (candidates.length > 0) {
    return candidates[0].box.id
  }

  return (
    boxes.find((b) => b.length === 0 && b.width === 0 && b.height === 0)?.id ??
    13
  )
}

function readCandidatePrice(entry: any): number | null {
  if (!entry || typeof entry !== "object") {
    return null
  }
  const fields = [
    entry.totalPrice,
    entry.TotalPrice,
    entry.total_price,
    entry.initPrice,
    entry.InitPrice,
    entry.init_price,
    entry.price,
    entry.Price,
    entry.amount,
    entry.Amount,
  ]
  for (const raw of fields) {
    if (raw !== undefined && raw !== null) {
      const num = Number(raw)
      if (Number.isFinite(num) && num >= 0) {
        return Math.round(num)
      }
    }
  }
  return null
}

function pickFromServiceEntries(
  entries: any[],
  preferredCourierCode?: string,
  preferredServiceType?: string
): number | null {
  const targetCourier = preferredCourierCode?.trim().toUpperCase()
  const targetService = preferredServiceType?.trim().toUpperCase()

  const priced = entries
    .map((entry) => ({
      courier: String(
        entry?.courierCode ?? entry?.CourierCode ?? entry?.courier_code ?? ""
      )
        .trim()
        .toUpperCase(),
      service: String(
        entry?.serviceType ?? entry?.ServiceType ?? entry?.service_type ?? ""
      )
        .trim()
        .toUpperCase(),
      price: readCandidatePrice(entry),
    }))
    .filter((item) => item.price !== null)

  if (priced.length === 0) {
    return null
  }

  if (targetCourier && targetService) {
    const exact = priced.find(
      (item) =>
        item.courier === targetCourier && item.service === targetService
    )
    if (exact) return exact.price
  }

  if (targetCourier) {
    const byCourier = priced.find((item) => item.courier === targetCourier)
    if (byCourier) return byCourier.price
  }

  return priced[0].price
}

function extractPostexPriceIrr(
  payload: any,
  preferredCourierCode?: string,
  preferredServiceType?: string
): number | null {
  const nestedServiceEntries: any[] = []
  const flatCandidates: unknown[] = []

  const collectFromShippingEntry = (entry: any) => {
    if (!entry || typeof entry !== "object") {
      return
    }
    for (const key of [
      "service_price",
      "service_prices",
      "ServicePrice",
      "ServicePrices",
    ]) {
      if (Array.isArray(entry[key])) {
        nestedServiceEntries.push(...entry[key])
      }
    }
    flatCandidates.push(
      entry.totalPrice,
      entry.TotalPrice,
      entry.total_price,
      entry.price,
      entry.Price,
      entry.amount,
      entry.Amount
    )
  }

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      collectFromShippingEntry(entry)
    }
  } else if (payload && typeof payload === "object") {
    for (const key of ["shipping_prices", "ShippingPrices"]) {
      if (Array.isArray(payload[key])) {
        for (const entry of payload[key]) {
          collectFromShippingEntry(entry)
        }
      }
    }
    for (const key of [
      "service_price",
      "service_prices",
      "ServicePrice",
      "ServicePrices",
    ]) {
      if (Array.isArray(payload[key])) {
        nestedServiceEntries.push(...payload[key])
      }
    }
    for (const dataKey of ["data", "Data"]) {
      const branch = payload[dataKey]
      if (Array.isArray(branch)) {
        for (const entry of branch) {
          collectFromShippingEntry(entry)
        }
      } else if (branch && typeof branch === "object") {
        for (const spKey of ["shipping_prices", "ShippingPrices"]) {
          if (Array.isArray(branch[spKey])) {
            for (const entry of branch[spKey]) {
              collectFromShippingEntry(entry)
            }
          }
        }
        collectFromShippingEntry(branch)
      }
    }
    flatCandidates.push(
      payload.totalPrice,
      payload.TotalPrice,
      payload.total_price,
      payload.price,
      payload.Price,
      payload.amount,
      payload.Amount
    )
  }

  if (nestedServiceEntries.length > 0) {
    const nestedPrice = pickFromServiceEntries(
      nestedServiceEntries,
      preferredCourierCode,
      preferredServiceType
    )
    if (nestedPrice !== null) {
      return nestedPrice
    }
  }

  for (const raw of flatCandidates) {
    if (raw !== undefined && raw !== null) {
      const num = Number(raw)
      if (Number.isFinite(num) && num >= 0) {
        return Math.round(num)
      }
    }
  }

  return null
}

async function readResponseBody(response: any): Promise<string> {
  if (!response) {
    return ""
  }
  if (typeof response.text === "function") {
    try {
      return await response.text()
    } catch {
      return ""
    }
  }
  if (typeof response.json === "function") {
    try {
      const parsed = await response.json()
      return parsed !== undefined ? JSON.stringify(parsed) : ""
    } catch {
      return ""
    }
  }
  return ""
}

async function parseResponseJson(response: any): Promise<any> {
  if (!response) {
    return null
  }
  if (typeof response.json === "function") {
    return await response.json().catch(() => null)
  }
  if (typeof response.text === "function") {
    const txt = await response.text().catch(() => "")
    if (!txt) return null
    try {
      return JSON.parse(txt)
    } catch {
      return null
    }
  }
  return null
}

/**
 * Fetches a live shipping quote in IRR along with resolved box/courier metadata
 * from the Postex API v1, logging full upstream errors and falling back once
 * without `courier.service_type` if Postex returns 4xx for `EXPRESS`.
 */
export async function fetchPostexQuoteDetails({
  fromCityCode,
  toCityCode,
  totalWeightGrams,
  totalValueIrr,
  lengthCm,
  widthCm,
  heightCm,
  courierCode = "IR_POST",
  serviceType,
  boxSizeId,
  customParcelId,
  logger,
}: PostexQuoteParams): Promise<PostexQuoteResult> {
  const apiUrl = process.env.POSTEX_API_URL || DEFAULT_POSTEX_QUOTES_URL
  const apiKey = process.env.POSTEX_API_KEY

  const resolvedFromCityCode =
    parsePositiveInt(fromCityCode) ??
    parsePositiveInt(process.env.POSTEX_ORIGIN_CITY_CODE) ??
    DEFAULT_TABRIZ_CITY_CODE

  const resolvedToCityCode = parsePositiveInt(toCityCode)
  if (resolvedToCityCode === undefined) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "کد شهر مقصد (to_city_code) برای استعلام هزینه ارسال پستکس نامعتبر است."
    )
  }

  const resolvedWeightGrams = Math.max(
    MIN_POSTEX_WEIGHT_GRAMS,
    Math.round(
      Number.isFinite(Number(totalWeightGrams)) && Number(totalWeightGrams) > 0
        ? Number(totalWeightGrams)
        : DEFAULT_ITEM_WEIGHT_GRAMS
    )
  )
  const resolvedValueIrr = Math.max(
    MIN_POSTEX_VALUE_IRR,
    Math.round(
      Number.isFinite(Number(totalValueIrr)) && Number(totalValueIrr) > 0
        ? Number(totalValueIrr)
        : MIN_POSTEX_VALUE_IRR
    )
  )
  const resolvedLengthCm = Math.max(
    1,
    Math.ceil(
      Number.isFinite(Number(lengthCm)) && Number(lengthCm) > 0
        ? Number(lengthCm)
        : DEFAULT_ITEM_LENGTH_CM
    )
  )
  const resolvedWidthCm = Math.max(
    1,
    Math.ceil(
      Number.isFinite(Number(widthCm)) && Number(widthCm) > 0
        ? Number(widthCm)
        : DEFAULT_ITEM_WIDTH_CM
    )
  )
  const resolvedHeightCm = Math.max(
    1,
    Math.ceil(
      Number.isFinite(Number(heightCm)) && Number(heightCm) > 0
        ? Number(heightCm)
        : DEFAULT_ITEM_HEIGHT_CM
    )
  )

  const explicitBoxTypeId = parsePositiveInt(boxSizeId)
  let resolvedBoxTypeId: number
  if (explicitBoxTypeId !== undefined) {
    resolvedBoxTypeId = explicitBoxTypeId
  } else {
    const boxes = await getPostexBoxes(apiUrl, apiKey, logger)
    resolvedBoxTypeId = selectBestPostexBoxTypeId(boxes, {
      lengthCm: resolvedLengthCm,
      widthCm: resolvedWidthCm,
      heightCm: resolvedHeightCm,
      totalWeightGrams: resolvedWeightGrams,
    })
  }

  const resolvedCourierCode = (courierCode || "IR_POST").trim() || "IR_POST"
  const initialServiceType =
    serviceType === null || (typeof serviceType === "string" && serviceType.trim() === "")
      ? undefined
      : serviceType?.trim() ||
        (resolvedCourierCode.toUpperCase() === "IR_POST"
          ? DEFAULT_POSTEX_SERVICE_TYPE
          : undefined)

  const collectionType =
    (process.env.POSTEX_COLLECTION_TYPE || DEFAULT_POSTEX_COLLECTION_TYPE).trim() ||
    DEFAULT_POSTEX_COLLECTION_TYPE

  const buildRequestBody = (activeServiceType?: string) => ({
    from_city_code: resolvedFromCityCode,
    collection_type: collectionType,
    courier: activeServiceType
      ? { courier_code: resolvedCourierCode, service_type: activeServiceType }
      : { courier_code: resolvedCourierCode },
    parcels: [
      {
        custom_parcel_id: customParcelId ?? "",
        to_city_code: resolvedToCityCode,
        payment_type: "SENDER",
        parcel_properties: {
          length: resolvedLengthCm,
          width: resolvedWidthCm,
          height: resolvedHeightCm,
          total_weight: resolvedWeightGrams,
          total_value: resolvedValueIrr,
          total_value_currency: "IRR",
          box_type_id: resolvedBoxTypeId,
          is_fragile: false,
          is_liquid: false,
        },
      },
    ],
    value_added_service: {
      request_label: false,
      request_packaging: false,
      request_sms_notification: false,
    },
  })

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }
  if (apiKey) {
    headers["x-api-key"] = apiKey
  }

  const callQuotesApi = async (activeServiceType?: string) => {
    const requestBody = buildRequestBody(activeServiceType)
    const signal =
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(15000)
        : undefined
    try {
      const response = await fetch(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        ...(signal ? { signal } : {}),
      })
      return { requestBody, response, activeServiceType }
    } catch (err: any) {
      safeLogPostex(
        logger,
        "error",
        `[Postex] Network/timeout error calling ${apiUrl} (service_type=${activeServiceType ?? "none"}, box_type_id=${resolvedBoxTypeId}): ${err?.message ?? err}`
      )
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "خطا در برقراری ارتباط با سرویس محاسبه نرخ پستکس. لطفاً مجدداً تلاش کنید."
      )
    }
  }

  const keyHint = !apiKey ? " [POSTEX_API_KEY missing]" : ""
  let attempt = await callQuotesApi(initialServiceType)

  if (!attempt.response.ok) {
    const status = attempt.response.status
    const rawBody = await readResponseBody(attempt.response)
    const isAuthFailure = status === 401 || status === 403

    safeLogPostex(
      logger,
      isAuthFailure ? "error" : "warn",
      `[Postex] Quote request failed (${status})${keyHint} for ${apiUrl} (service_type=${attempt.activeServiceType ?? "none"}, box_type_id=${resolvedBoxTypeId}): ${rawBody} | request=${JSON.stringify(attempt.requestBody)}`
    )

    if (
      !isAuthFailure &&
      status >= 400 &&
      status < 500 &&
      attempt.activeServiceType
    ) {
      attempt = await callQuotesApi(undefined)
      if (!attempt.response.ok) {
        const retryBody = await readResponseBody(attempt.response)
        safeLogPostex(
          logger,
          "error",
          `[Postex] Fallback quote request failed (${attempt.response.status})${keyHint} for ${apiUrl} (box_type_id=${resolvedBoxTypeId}): ${retryBody} | request=${JSON.stringify(attempt.requestBody)}`
        )
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `خطا در استعلام نرخ ارسال از پستکس (کد وضعیت: ${attempt.response.status}).`
        )
      }
    } else {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `خطا در استعلام نرخ ارسال از پستکس (کد وضعیت: ${status}).`
      )
    }
  }

  let payload = await parseResponseJson(attempt.response)
  let priceIrr = extractPostexPriceIrr(
    payload,
    resolvedCourierCode,
    attempt.activeServiceType
  )

  if (priceIrr === null && attempt.activeServiceType) {
    safeLogPostex(
      logger,
      "warn",
      `[Postex] Quote response contained no matching price for service_type=${attempt.activeServiceType}; retrying without service_type. payload=${JSON.stringify(payload)}`
    )
    const fallbackAttempt = await callQuotesApi(undefined)
    if (!fallbackAttempt.response.ok) {
      const retryBody = await readResponseBody(fallbackAttempt.response)
      safeLogPostex(
        logger,
        "error",
        `[Postex] Fallback quote request failed (${fallbackAttempt.response.status})${keyHint} for ${apiUrl} (box_type_id=${resolvedBoxTypeId}): ${retryBody} | request=${JSON.stringify(fallbackAttempt.requestBody)}`
      )
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `خطا در استعلام نرخ ارسال از پستکس (کد وضعیت: ${fallbackAttempt.response.status}).`
      )
    }
    attempt = fallbackAttempt
    payload = await parseResponseJson(attempt.response)
    priceIrr = extractPostexPriceIrr(payload, resolvedCourierCode, undefined)
  }

  if (priceIrr === null || !Number.isFinite(priceIrr) || priceIrr < 0) {
    safeLogPostex(
      logger,
      "error",
      `[Postex] Invalid quote payload from ${apiUrl}: ${JSON.stringify(payload)}`
    )
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "پاسخ نامعتبر از سرویس محاسبه نرخ پستکس دریافت شد."
    )
  }

  return {
    priceIrr: Math.round(priceIrr),
    boxTypeId: resolvedBoxTypeId,
    courierCode: resolvedCourierCode,
    serviceType: attempt.activeServiceType,
  }
}

/**
 * Fetches a live shipping quote in IRR from the Postex API.
 */
export async function fetchPostexQuoteIrr(
  params: PostexQuoteParams
): Promise<number> {
  const result = await fetchPostexQuoteDetails(params)
  return result.priceIrr
}
