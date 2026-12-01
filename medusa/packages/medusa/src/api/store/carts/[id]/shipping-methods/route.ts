import { addShippingMethodToCartWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { AdditionalData, HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import { assertCartObjectOwnership, refetchCart } from "../../helpers"
import { defaultStoreCartFields } from "../../query-config"
import {
  getActiveFreeShippingStatus,
  isTabrizShippingAddress,
} from "../../../shipping-options/free-shipping"
import {
  fetchPostexQuoteDetails,
  parsePositiveInt,
  resolveCartParcelProperties,
  resolveOriginPostexCityCode,
  resolvePostexLogger,
  TABRIZ_CITY_CODES,
  TABRIZ_COURIER_NOTE,
} from "./postex"

type ShippingMethodKind = "postex_post" | "tabriz_courier" | "standard"

const PROTECTED_SHIPPING_DATA_KEYS = new Set([
  "code",
  "quoted_amount_irr",
  "quoted_weight_grams",
  "quoted_value_irr",
  "quoted_dimensions_cm",
  "original_amount",
  "original_amount_irr",
  "is_free_shipping",
  "free_shipping_rule_id",
  "shipping_payment_type",
  "payment_type",
  "shipping_note",
  "provider",
  "provider_id",
  "amount",
])

function sanitizeClientShippingData(
  incoming: unknown
): Record<string, unknown> {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return {}
  }
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(
    incoming as Record<string, unknown>
  )) {
    if (!PROTECTED_SHIPPING_DATA_KEYS.has(key)) {
      clean[key] = value
    }
  }
  return clean
}

function isDbOptionDisabledOrReturn(opt: any): boolean {
  if (!opt) return false
  if (opt?.metadata?.is_active === false) {
    return true
  }
  const rules = Array.isArray(opt?.rules) ? opt.rules : []
  return rules.some(
    (r: any) =>
      (r?.attribute === "enabled_in_store" &&
        (r?.value === "false" || r?.values?.[0]?.value === "false")) ||
      (r?.attribute === "is_return" &&
        (r?.value === "true" || r?.values?.[0]?.value === "true"))
  )
}

async function resolveShippingOptionKind(
  scope: MedusaRequest["scope"],
  optionId: string
): Promise<{
  kind: ShippingMethodKind
  name?: string
  existsInDb: boolean
}> {
  let existsInDb = false
  let resolvedName: string | undefined
  let resolvedCode = ""

  try {
    const remoteQuery = scope.resolve<any>(ContainerRegistrationKeys.REMOTE_QUERY)
    if (typeof remoteQuery === "function") {
      const queryObj = remoteQueryObjectFromString({
        entryPoint: "shipping_option",
        variables: { filters: { id: optionId } },
        fields: [
          "id",
          "name",
          "provider_id",
          "data",
          "metadata",
          "rules.attribute",
          "rules.value",
        ],
      })
      const rows = await remoteQuery(queryObj)
      const opt = Array.isArray(rows) ? rows[0] : rows?.rows?.[0]
      if (opt && (!opt.id || opt.id === optionId)) {
        existsInDb = true
        if (isDbOptionDisabledOrReturn(opt)) {
          throw new MedusaError(
            MedusaError.Types.INVALID_DATA,
            "روش ارسال انتخاب‌شده غیرفعال یا نامعتبر است."
          )
        }
        resolvedName = opt?.name
        resolvedCode = String(
          opt?.data?.code ?? opt?.metadata?.code ?? opt?.provider_id ?? ""
        )
      }
    }
  } catch (err) {
    if (err instanceof MedusaError) {
      throw err
    }
    // Ignore lookup failure when query layer is unavailable; treat as virtual/standard below
  }

  if (resolvedCode === "postex_post" || optionId === "postex_post") {
    return {
      kind: "postex_post",
      name: resolvedName || "ارسال با پست (پستکس)",
      existsInDb,
    }
  }
  if (resolvedCode === "tabriz_courier" || optionId === "tabriz_courier") {
    return {
      kind: "tabriz_courier",
      name: resolvedName || "ارسال داخل شهر تبریز (اسنپ / پیک)",
      existsInDb,
    }
  }

  return { kind: "standard", name: resolvedName, existsInDb }
}

export const POST = async (
  req: MedusaRequest<
    HttpTypes.StoreAddCartShippingMethods & AdditionalData,
    HttpTypes.SelectParams
  >,
  res: MedusaResponse<HttpTypes.StoreCartResponse>
) => {
  const payload = req.validatedBody
  const cartId = req.params.id
  const normalizedOptions = Array.isArray(payload) ? payload : [payload]

  const cartService = req.scope.resolve<any>(Modules.CART)
  const existingCart = await cartService
    .retrieveCart(cartId, {
      relations: ["items", "shipping_address", "shipping_methods"],
    })
    .catch(() => null)

  if (!existingCart) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Cart with id '${cartId}' not found`
    )
  }

  assertCartObjectOwnership(
    existingCart,
    (req as AuthenticatedMedusaRequest).auth_context
  )

  const preparedOptions: Array<{
    id: string
    data?: Record<string, unknown>
    kind: ShippingMethodKind
    name?: string
    dynamicAmountIrr?: number
    existsInDb: boolean
  }> = []

  let cartMetadataPatch: Record<string, unknown> | null = null

  for (const option of normalizedOptions) {
    const { kind, name, existsInDb } = await resolveShippingOptionKind(
      req.scope,
      option.option_id
    )
    const rawData = sanitizeClientShippingData(option.data)

    if (kind === "postex_post") {
      const addressCityCode = Number(
        existingCart.shipping_address?.metadata?.city_code
      )
      const requestedCityCode =
        rawData.to_city_code ?? rawData.city_code ?? undefined
      const parsedRequestedCityCode =
        requestedCityCode !== undefined ? Number(requestedCityCode) : NaN

      if (
        Number.isFinite(addressCityCode) &&
        addressCityCode > 0 &&
        Number.isFinite(parsedRequestedCityCode) &&
        parsedRequestedCityCode > 0 &&
        parsedRequestedCityCode !== addressCityCode
      ) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "کد شهر مقصد با آدرس ارسال ثبت‌شده روی سبد خرید مطابقت ندارد."
        )
      }

      const toCityCode =
        Number.isFinite(addressCityCode) && addressCityCode > 0
          ? addressCityCode
          : parsedRequestedCityCode

      if (!Number.isFinite(toCityCode) || toCityCode <= 0) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "کد شهر مقصد (to_city_code) برای محاسبه هزینه ارسال پستکس الزامی است."
        )
      }

      const parcel = await resolveCartParcelProperties(req.scope, existingCart)
      const fromCityCode = await resolveOriginPostexCityCode(req.scope)
      const logger = resolvePostexLogger(req.scope)
      const clientBoxSizeId = parsePositiveInt(
        rawData.box_size_id ?? rawData.box_type_id
      )

      const quote = await fetchPostexQuoteDetails({
        fromCityCode,
        toCityCode,
        totalWeightGrams: parcel.totalWeightGrams,
        totalValueIrr: parcel.totalValueIrr,
        lengthCm: parcel.lengthCm,
        widthCm: parcel.widthCm,
        heightCm: parcel.heightCm,
        courierCode:
          typeof rawData.courier_code === "string"
            ? rawData.courier_code
            : undefined,
        serviceType:
          typeof rawData.service_type === "string"
            ? rawData.service_type
            : undefined,
        boxSizeId: clientBoxSizeId,
        customParcelId: cartId,
        logger,
      })
      const quotedAmountIrr = quote.priceIrr

      const freeShippingStatus = await getActiveFreeShippingStatus(
        req.scope,
        cartId
      )
      const isFreeShipping = Boolean(freeShippingStatus.status.is_eligible)
      const eligibleRuleId = freeShippingStatus.eligibleRule?.id ?? null
      const finalAmountIrr = isFreeShipping ? 0 : quotedAmountIrr

      cartMetadataPatch = {
        shipping_method_code: "postex_post",
        shipping_payment_type: "prepaid",
        shipping_note: null,
        free_shipping_rule_id: isFreeShipping ? eligibleRuleId : null,
        free_shipping_applied: isFreeShipping,
      }

      preparedOptions.push({
        id: option.option_id,
        kind,
        name: name || "ارسال با پست (پستکس)",
        dynamicAmountIrr: finalAmountIrr,
        existsInDb,
        data: {
          ...rawData,
          code: "postex_post",
          to_city_code: toCityCode,
          box_type_id: quote.boxTypeId,
          quoted_weight_grams: parcel.totalWeightGrams,
          quoted_value_irr: parcel.totalValueIrr,
          quoted_dimensions_cm: `${parcel.lengthCm}x${parcel.widthCm}x${parcel.heightCm}`,
          quoted_amount_irr: quotedAmountIrr,
          is_free_shipping: isFreeShipping,
          free_shipping_rule_id: isFreeShipping ? eligibleRuleId : null,
        },
      })
    } else if (kind === "tabriz_courier") {
      const hasAddressCity = Boolean(
        existingCart.shipping_address?.city ||
          existingCart.shipping_address?.metadata?.city_code
      )
      if (
        hasAddressCity &&
        !isTabrizShippingAddress(existingCart.shipping_address)
      ) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "ارسال پیک داخل شهر تبریز فقط برای آدرس‌های شهر تبریز مجاز است."
        )
      }

      const requestedCityCode =
        rawData.to_city_code ?? rawData.city_code ?? undefined
      if (
        requestedCityCode !== undefined &&
        !TABRIZ_CITY_CODES.has(Number(requestedCityCode))
      ) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "ارسال پیک داخل شهر تبریز فقط برای شهر تبریز (کد 74) مجاز است."
        )
      }

      cartMetadataPatch = {
        shipping_method_code: "tabriz_courier",
        shipping_payment_type: "pay_on_delivery",
        shipping_note: TABRIZ_COURIER_NOTE,
        free_shipping_rule_id: null,
        free_shipping_applied: false,
      }

      preparedOptions.push({
        id: option.option_id,
        kind,
        name: name || "ارسال داخل شهر تبریز (اسنپ / پیک)",
        dynamicAmountIrr: 0,
        existsInDb,
        data: {
          ...rawData,
          code: "tabriz_courier",
          payment_type: "pay_on_delivery",
          shipping_note: TABRIZ_COURIER_NOTE,
        },
      })
    } else {
      if (
        cartMetadataPatch !== null ||
        existingCart.metadata?.shipping_method_code === "tabriz_courier" ||
        existingCart.metadata?.shipping_method_code === "postex_post"
      ) {
        cartMetadataPatch = {
          shipping_method_code: null,
          shipping_payment_type: null,
          shipping_note: null,
        }
      }

      preparedOptions.push({
        id: option.option_id,
        kind,
        name,
        existsInDb,
        data: rawData,
      })
    }
  }

  let workflowSucceeded = false
  try {
    await addShippingMethodToCartWorkflow(req.scope).run({
      input: {
        options: preparedOptions.map((o) => ({ id: o.id, data: o.data })),
        cart_id: cartId,
        additional_data: payload.additional_data,
      },
    })
    workflowSucceeded = true
  } catch (err) {
    const allVirtualCustomOptions =
      preparedOptions.length > 0 &&
      preparedOptions.every(
        (o) =>
          !o.existsInDb &&
          (o.kind === "postex_post" || o.kind === "tabriz_courier")
      )
    if (!allVirtualCustomOptions) {
      throw err
    }
  }

  if (!workflowSucceeded) {
    // Fallback when postex_post / tabriz_courier is passed without a pre-seeded DB shipping_option row
    const existingMethods = existingCart.shipping_methods ?? []
    if (existingMethods.length > 0 && typeof cartService.deleteShippingMethods === "function") {
      await cartService.deleteShippingMethods(
        existingMethods.map((m: any) => m.id).filter(Boolean)
      )
    }
    await cartService.addShippingMethods(
      cartId,
      preparedOptions.map((o) => ({
        name: o.name || o.id,
        amount: o.dynamicAmountIrr ?? 0,
        shipping_option_id: o.id,
        data: o.data,
      }))
    )
  } else {
    // Sync dynamic amounts (Postex quote, Tabriz courier 0 IRR, and FreeShippingRule on standard options)
    const dynamicOptions = preparedOptions.filter(
      (o) => o.dynamicAmountIrr !== undefined
    )
    const standardOptions = preparedOptions.filter((o) => o.kind === "standard")

    if (
      (dynamicOptions.length > 0 || standardOptions.length > 0) &&
      typeof cartService.updateShippingMethods === "function"
    ) {
      const refreshed = await cartService
        .retrieveCart(cartId, { relations: ["shipping_methods"] })
        .catch(() => null)
      const methods = refreshed?.shipping_methods ?? []
      const updates: Array<{
        id: string
        amount: number
        data?: Record<string, unknown>
      }> = []

      for (const opt of dynamicOptions) {
        const matched = methods.find(
          (m: any) => m.shipping_option_id === opt.id
        )
        if (matched?.id) {
          updates.push({
            id: matched.id,
            amount: opt.dynamicAmountIrr!,
            data: opt.data,
          })
        }
      }

      if (standardOptions.length > 0) {
        const freeShippingStatus = await getActiveFreeShippingStatus(
          req.scope,
          cartId
        )
        const isFree = Boolean(freeShippingStatus.status.is_eligible)
        const eligibleRuleId = freeShippingStatus.eligibleRule?.id ?? null

        if (isFree) {
          cartMetadataPatch = {
            ...(cartMetadataPatch ?? {}),
            free_shipping_rule_id: eligibleRuleId,
            free_shipping_applied: true,
          }
        }

        for (const opt of standardOptions) {
          const matched = methods.find(
            (m: any) => m.shipping_option_id === opt.id
          )
          if (matched?.id) {
            const originalAmount = Math.max(
              0,
              Math.round(Number(matched.amount ?? matched.raw_amount ?? 0))
            )
            updates.push({
              id: matched.id,
              amount: isFree ? 0 : originalAmount,
              data: {
                ...sanitizeClientShippingData(matched.data ?? opt.data),
                original_amount_irr: originalAmount,
                is_free_shipping: isFree,
                free_shipping_rule_id: isFree ? eligibleRuleId : null,
              },
            })
          }
        }
      }

      if (updates.length > 0) {
        await cartService.updateShippingMethods(updates)
      }
    }
  }

  if (cartMetadataPatch && typeof cartService.updateCarts === "function") {
    await cartService.updateCarts(cartId, {
      metadata: {
        ...(existingCart.metadata ?? {}),
        ...cartMetadataPatch,
      },
    })
  }

  const fields =
    req.queryConfig?.fields && req.queryConfig.fields.length > 0
      ? req.queryConfig.fields
      : defaultStoreCartFields

  const cart = await refetchCart(cartId, req.scope, fields)

  res.status(200).json({ cart })
}
