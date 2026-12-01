import { MedusaContainer } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  remoteQueryObjectFromString,
} from "@medusajs/framework/utils"
import {
  computeCartWeightAndValue,
  fetchPostexQuoteDetails,
  parsePositiveInt,
  resolveCartParcelProperties,
  resolveOriginPostexCityCode,
  resolvePostexLogger,
} from "../carts/[id]/shipping-methods/postex"

const freeShippingRuleLocks = new Map<string, Promise<unknown>>()

async function withFreeShippingRuleLock<T>(
  ruleId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = freeShippingRuleLocks.get(ruleId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate, () => gate)
  freeShippingRuleLocks.set(ruleId, tail)
  try {
    await prev.catch(() => undefined)
    return await fn()
  } finally {
    release()
    if (freeShippingRuleLocks.get(ruleId) === tail) {
      freeShippingRuleLocks.delete(ruleId)
    }
  }
}

export interface FreeShippingStatus {
  has_active_rule: boolean
  is_eligible: boolean
  rule_title: string | null
  min_purchase_amount_irr: number | null
  remaining_amount_irr: number | null
}

const TABRIZ_CITY_CODE = 128

export function isTabrizShippingAddress(address: any): boolean {
  if (!address || typeof address !== "object") {
    return false
  }
  const cityCode = Number(address?.metadata?.city_code ?? address?.city_code)
  if (Number.isFinite(cityCode) && cityCode > 0) {
    return cityCode === TABRIZ_CITY_CODE
  }
  const rawCity = String(address?.city || "")
    .trim()
    .toLowerCase()
  if (!rawCity) {
    return false
  }
  return (
    rawCity === "تبریز" ||
    rawCity === "تبريز" ||
    rawCity === "tabriz" ||
    rawCity.includes("تبریز") ||
    rawCity.includes("tabriz")
  )
}

function isRuleTimeActive(rule: any, now: number): boolean {
  if (rule.starts_at && new Date(rule.starts_at).getTime() > now) {
    return false
  }
  if (rule.ends_at && new Date(rule.ends_at).getTime() < now) {
    return false
  }
  return true
}

function isRuleWithinUsageLimit(rule: any): boolean {
  const rawLimit = rule?.usage_limit ?? rule?.metadata?.usage_limit
  if (rawLimit === null || rawLimit === undefined) {
    return true
  }
  const usageLimit = Number(rawLimit)
  if (!Number.isFinite(usageLimit) || usageLimit <= 0) {
    return true
  }
  const usedCount = Number(rule?.used_count ?? rule?.metadata?.used_count ?? 0)
  return (Number.isFinite(usedCount) ? usedCount : 0) < usageLimit
}

function isRuleScopeMatching(
  rule: any,
  cartProductIds: Set<string>,
  cartCategoryIds: Set<string>,
  cartCampaignIds: Set<string>
): boolean {
  if (rule.scope === "store") {
    return true
  }
  if (rule.scope === "products" && Array.isArray(rule.product_ids)) {
    return rule.product_ids.some((pid: string) => cartProductIds.has(pid))
  }
  if (rule.scope === "categories" && Array.isArray(rule.category_ids)) {
    return rule.category_ids.some((cid: string) => cartCategoryIds.has(cid))
  }
  if (rule.scope === "campaign" && rule.campaign_id) {
    return cartCampaignIds.has(String(rule.campaign_id))
  }
  return false
}

/**
 * Resolves the post-discount payable merchandise amount in IRR (excluding shipping)
 * so free-shipping thresholds are evaluated after discounts without shipping self-qualifying.
 */
export function resolveCartPayableAmountIrr(cart: any): number {
  if (!cart || typeof cart !== "object") {
    return 0
  }

  if (cart.item_total !== undefined && cart.item_total !== null) {
    const itemTotal = Number(cart.item_total)
    if (Number.isFinite(itemTotal)) {
      return Math.max(0, Math.round(itemTotal))
    }
  }

  if (cart.total !== undefined && cart.total !== null) {
    const total = Number(cart.total)
    if (Number.isFinite(total)) {
      const shippingTotal = Number(cart.shipping_total ?? 0)
      return Math.max(
        0,
        Math.round(total - (Number.isFinite(shippingTotal) ? shippingTotal : 0))
      )
    }
  }

  const rawSubtotal =
    cart.item_subtotal !== undefined && cart.item_subtotal !== null
      ? Number(cart.item_subtotal)
      : cart.subtotal !== undefined && cart.subtotal !== null
        ? Number(cart.subtotal)
        : Array.isArray(cart.items)
          ? cart.items.reduce(
              (sum: number, item: any) =>
                sum + Number(item?.unit_price ?? 0) * Number(item?.quantity ?? 0),
              0
            )
          : 0

  const explicitDiscount =
    cart.item_discount_total !== undefined && cart.item_discount_total !== null
      ? Number(cart.item_discount_total)
      : cart.discount_total !== undefined && cart.discount_total !== null
        ? Number(cart.discount_total)
        : Array.isArray(cart.items)
          ? cart.items.reduce(
              (sum: number, item: any) =>
                sum +
                (Array.isArray(item?.adjustments)
                  ? item.adjustments.reduce(
                      (s: number, adj: any) => s + Number(adj?.amount ?? 0),
                      0
                    )
                  : 0),
              0
            )
          : 0

  const safeSubtotal = Number.isFinite(rawSubtotal) ? rawSubtotal : 0
  const safeDiscount = Number.isFinite(explicitDiscount) ? explicitDiscount : 0
  return Math.max(0, Math.round(safeSubtotal - safeDiscount))
}

async function loadCartForFreeShipping(
  scope: MedusaContainer,
  cartOrId?: string | any
): Promise<any> {
  if (!cartOrId) {
    return null
  }
  if (typeof cartOrId !== "string") {
    return cartOrId
  }

  try {
    const remoteQuery = scope.resolve<any>(ContainerRegistrationKeys.REMOTE_QUERY)
    if (typeof remoteQuery === "function") {
      const queryObj = remoteQueryObjectFromString({
        entryPoint: "cart",
        variables: { filters: { id: cartOrId } },
        fields: [
          "id",
          "total",
          "subtotal",
          "item_total",
          "item_subtotal",
          "discount_total",
          "item_discount_total",
          "shipping_total",
          "items.id",
          "items.product_id",
          "items.product.categories.id",
          "items.quantity",
          "items.unit_price",
          "items.adjustments.amount",
          "promotions.id",
          "promotions.campaign_id",
          "promotions.campaign.id",
        ],
      })
      const [queriedCart] = await remoteQuery(queryObj)
      if (queriedCart) {
        return queriedCart
      }
    }
  } catch {
    // Fall back to Modules.CART when remoteQuery is unavailable in unit tests
  }

  const cartService = scope.resolve<any>(Modules.CART)
  if (!cartService?.retrieveCart) {
    return null
  }
  return await cartService
    .retrieveCart(cartOrId, { relations: ["items", "items.adjustments"] })
    .catch(() =>
      cartService
        .retrieveCart(cartOrId, { relations: ["items"] })
        .catch(() => null)
    )
}

/**
 * Computes active free-shipping rule status and remaining threshold for a cart (or storewide).
 */
export async function getActiveFreeShippingStatus(
  scope: MedusaContainer,
  cartOrId?: string | any
): Promise<{
  status: FreeShippingStatus
  activeRules: any[]
  eligibleRule: any | null
}> {
  const emptyStatus: FreeShippingStatus = {
    has_active_rule: false,
    is_eligible: false,
    rule_title: null,
    min_purchase_amount_irr: null,
    remaining_amount_irr: null,
  }

  try {
    const promotionService = scope.resolve<any>(Modules.PROMOTION)
    if (!promotionService?.listFreeShippingRules) {
      return { status: emptyStatus, activeRules: [], eligibleRule: null }
    }

    const rules = await promotionService.listFreeShippingRules({ is_active: true })
    const now = Date.now()
    const activeRules = (rules ?? []).filter(
      (r: any) => isRuleTimeActive(r, now) && isRuleWithinUsageLimit(r)
    )

    if (activeRules.length === 0) {
      return { status: emptyStatus, activeRules: [], eligibleRule: null }
    }

    const cart = await loadCartForFreeShipping(scope, cartOrId)
    const cartPayableAmount = resolveCartPayableAmountIrr(cart)
    const cartProductIds = new Set<string>(
      (cart?.items ?? []).map((i: any) => i.product_id).filter(Boolean)
    )
    const cartCategoryIds = new Set<string>(
      (cart?.items ?? [])
        .flatMap((i: any) => [
          ...(Array.isArray(i?.category_ids) ? i.category_ids : []),
          ...(Array.isArray(i?.product?.categories)
            ? i.product.categories.map((c: any) => c?.id)
            : []),
        ])
        .filter(Boolean)
    )
    const cartCampaignIds = new Set<string>(
      (cart?.promotions ?? [])
        .flatMap((p: any) => [p?.campaign_id, p?.campaign?.id])
        .filter(Boolean)
    )

    const eligibleRule = cart
      ? activeRules.find((rule: any) => {
          if (
            !isRuleScopeMatching(
              rule,
              cartProductIds,
              cartCategoryIds,
              cartCampaignIds
            )
          ) {
            return false
          }
          if (
            rule.min_purchase_amount != null &&
            cartPayableAmount < Number(rule.min_purchase_amount)
          ) {
            return false
          }
          const rawMaxPurchase =
            rule.max_purchase_amount ?? rule.metadata?.max_purchase_amount
          if (
            rawMaxPurchase != null &&
            Number.isFinite(Number(rawMaxPurchase)) &&
            cartPayableAmount > Number(rawMaxPurchase)
          ) {
            return false
          }
          return true
        })
      : undefined

    const displayRule =
      eligibleRule ??
      activeRules.find((r: any) => r.scope === "store") ??
      activeRules[0]

    const minPurchaseIrr =
      displayRule?.min_purchase_amount != null
        ? Number(displayRule.min_purchase_amount)
        : null

    const remainingAmountIrr = eligibleRule
      ? 0
      : minPurchaseIrr != null
        ? Math.max(0, minPurchaseIrr - cartPayableAmount)
        : null

    return {
      status: {
        has_active_rule: true,
        is_eligible: Boolean(eligibleRule),
        rule_title: displayRule?.title ?? null,
        min_purchase_amount_irr: minPurchaseIrr,
        remaining_amount_irr: remainingAmountIrr,
      },
      activeRules,
      eligibleRule: eligibleRule ?? null,
    }
  } catch {
    return { status: emptyStatus, activeRules: [], eligibleRule: null }
  }
}

/**
 * Evaluates active FreeShippingRule records against a cart's post-discount payable amount and items.
 */
export async function isCartEligibleForFreeShipping(
  scope: MedusaContainer,
  cartOrId: string | any
): Promise<boolean> {
  if (!cartOrId) {
    return false
  }
  const { status } = await getActiveFreeShippingStatus(scope, cartOrId)
  return status.is_eligible
}

/**
 * Re-evaluates existing cart shipping methods after cart mutations or before payment initiation
 * so free-shipping discounts, original shipping costs, and Tabriz city restrictions stay consistent.
 */
export async function recalculateCartShippingAndFreeShipping(
  scope: MedusaContainer,
  cartId: string,
  options: { strictTabrizAddress?: boolean } = {}
): Promise<boolean> {
  if (!cartId) {
    return false
  }

  let cartService: any = null
  try {
    cartService = scope.resolve<any>(Modules.CART)
  } catch {
    cartService = null
  }
  if (!cartService?.retrieveCart) {
    return false
  }

  const cart = await cartService
    .retrieveCart(cartId, {
      relations: [
        "items",
        "items.adjustments",
        "shipping_address",
        "shipping_methods",
      ],
    })
    .catch(() =>
      cartService
        .retrieveCart(cartId, {
          relations: ["items", "shipping_address", "shipping_methods"],
        })
        .catch(() => null)
    )

  if (!cart || cart.completed_at) {
    return false
  }

  const methods: any[] = Array.isArray(cart.shipping_methods)
    ? cart.shipping_methods
    : []
  if (methods.length === 0) {
    return false
  }

  let mutated = false

  const dbOptionById = new Map<string, any>()
  const optionIds = Array.from(
    new Set(
      methods
        .map((m) => m?.shipping_option_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  )
  if (optionIds.length > 0) {
    try {
      const fulfillmentService = scope.resolve<any>(Modules.FULFILLMENT)
      if (typeof fulfillmentService?.listShippingOptions === "function") {
        const dbOpts = await fulfillmentService
          .listShippingOptions({ id: optionIds })
          .catch(() => [])
        for (const opt of dbOpts ?? []) {
          if (opt?.id) {
            dbOptionById.set(String(opt.id), opt)
          }
        }
      }
    } catch {
      // Fulfillment module may be omitted in minimal unit test scopes
    }
  }

  const resolveTrustedOptionCode = (sm: any): string => {
    const optId = String(sm?.shipping_option_id ?? "").trim()
    const dbOpt = optId ? dbOptionById.get(optId) : undefined
    if (dbOpt) {
      const dbCode = String(
        dbOpt?.data?.code ??
          dbOpt?.metadata?.code ??
          dbOpt?.type?.code ??
          (String(dbOpt?.provider_id ?? "").toLowerCase().includes("postex")
            ? "postex_post"
            : "")
      )
        .trim()
        .toLowerCase()
      return dbCode || optId.toLowerCase()
    }
    const lowerId = optId.toLowerCase()
    if (lowerId === "tabriz_courier" || lowerId === "postex_post") {
      return lowerId
    }
    return lowerId
  }

  for (const sm of methods) {
    const code = resolveTrustedOptionCode(sm)

    if (code === "tabriz_courier") {
      const hasAddressCity = Boolean(
        cart.shipping_address?.city ||
          cart.shipping_address?.metadata?.city_code
      )
      if (!isTabrizShippingAddress(cart.shipping_address)) {
        if (options.strictTabrizAddress) {
          throw new MedusaError(
            MedusaError.Types.INVALID_DATA,
            "ارسال پیک داخل شهر تبریز فقط برای آدرس‌های شهر تبریز مجاز است."
          )
        }
        if (hasAddressCity && typeof cartService.deleteShippingMethods === "function") {
          await cartService.deleteShippingMethods([sm.id]).catch(() => undefined)
          mutated = true
        }
      }
    }
  }

  const { status, eligibleRule } = await getActiveFreeShippingStatus(
    scope,
    cartId
  )
  const isEligible = Boolean(status.is_eligible)
  const eligibleRuleId = eligibleRule?.id ? String(eligibleRule.id) : null
  const updates: Array<{
    id: string
    amount: number
    data: Record<string, unknown>
  }> = []

  const hasPostexMethod = methods.some(
    (sm) => sm?.id && resolveTrustedOptionCode(sm) === "postex_post"
  )
  const parcel = hasPostexMethod
    ? await resolveCartParcelProperties(scope, cart)
    : computeCartWeightAndValue(cart)
  const { totalWeightGrams, totalValueIrr, lengthCm, widthCm, heightCm } = parcel
  const dimsKey = `${lengthCm}x${widthCm}x${heightCm}`
  const postexLogger = hasPostexMethod ? resolvePostexLogger(scope) : undefined
  const cartCityCode = Number(
    cart.shipping_address?.metadata?.city_code ?? cart.shipping_address?.city_code
  )

  for (const sm of methods) {
    if (!sm?.id) continue
    const code = resolveTrustedOptionCode(sm)

    if (code === "tabriz_courier") {
      continue
    }

    const currentAmount = Number(sm.amount ?? sm.raw_amount ?? 0)
    const smData = (sm.data ?? {}) as Record<string, unknown>

    if (code === "postex_post") {
      let baseQuoted = Number(smData.quoted_amount_irr ?? currentAmount)
      if (!Number.isFinite(baseQuoted) || baseQuoted < 0) {
        continue
      }

      const prevCityCode = Number(smData.to_city_code ?? 0)
      const targetCityCode =
        Number.isFinite(cartCityCode) && cartCityCode > 0
          ? cartCityCode
          : prevCityCode
      const weightChanged =
        smData.quoted_weight_grams !== undefined &&
        Number(smData.quoted_weight_grams) !== totalWeightGrams
      const valueChanged =
        smData.quoted_value_irr !== undefined &&
        Number(smData.quoted_value_irr) !== totalValueIrr
      const dimsChanged =
        smData.quoted_dimensions_cm !== undefined &&
        String(smData.quoted_dimensions_cm) !== dimsKey
      const parcelChanged = weightChanged || valueChanged || dimsChanged
      const cityChanged =
        targetCityCode > 0 &&
        prevCityCode > 0 &&
        targetCityCode !== prevCityCode
      const inputsChanged = parcelChanged || cityChanged

      let requoted = false
      let resolvedBoxTypeId = parsePositiveInt(
        smData.box_type_id ?? smData.box_size_id
      )
      if (inputsChanged && targetCityCode > 0) {
        const canFetch =
          process.env.NODE_ENV !== "test" ||
          Boolean(process.env.POSTEX_API_KEY) ||
          typeof (globalThis.fetch as any)?.mock === "object"
        if (canFetch) {
          const fromCityCode = await resolveOriginPostexCityCode(scope)
          const quote = await fetchPostexQuoteDetails({
            fromCityCode,
            toCityCode: targetCityCode,
            totalWeightGrams,
            totalValueIrr,
            lengthCm,
            widthCm,
            heightCm,
            courierCode:
              typeof smData.courier_code === "string"
                ? smData.courier_code
                : undefined,
            serviceType:
              typeof smData.service_type === "string"
                ? smData.service_type
                : undefined,
            boxSizeId: parcelChanged ? undefined : resolvedBoxTypeId,
            customParcelId: cartId,
            logger: postexLogger,
          })
          baseQuoted = quote.priceIrr
          resolvedBoxTypeId = quote.boxTypeId
          requoted = true
        }
      }

      const nextAmount = isEligible ? 0 : Math.round(baseQuoted)
      const prevFreeFlag = Boolean(smData.is_free_shipping)
      if (
        requoted ||
        currentAmount !== nextAmount ||
        prevFreeFlag !== isEligible ||
        (isEligible && smData.free_shipping_rule_id !== eligibleRuleId)
      ) {
        updates.push({
          id: sm.id,
          amount: nextAmount,
          data: {
            ...smData,
            ...(targetCityCode > 0 ? { to_city_code: targetCityCode } : {}),
            ...(resolvedBoxTypeId !== undefined
              ? { box_type_id: resolvedBoxTypeId }
              : {}),
            quoted_weight_grams: totalWeightGrams,
            quoted_value_irr: totalValueIrr,
            quoted_dimensions_cm: dimsKey,
            quoted_amount_irr: Math.round(baseQuoted),
            is_free_shipping: isEligible,
            free_shipping_rule_id: isEligible ? eligibleRuleId : null,
          },
        })
      }
    } else {
      const baseStandard = Number(
        smData.original_amount_irr !== undefined
          ? smData.original_amount_irr
          : currentAmount
      )
      if (!Number.isFinite(baseStandard) || baseStandard < 0) {
        continue
      }
      const nextAmount = isEligible ? 0 : Math.round(baseStandard)
      const prevFreeFlag = Boolean(smData.is_free_shipping)
      if (
        (isEligible &&
          (currentAmount !== 0 ||
            !prevFreeFlag ||
            smData.free_shipping_rule_id !== eligibleRuleId)) ||
        (!isEligible && prevFreeFlag)
      ) {
        updates.push({
          id: sm.id,
          amount: nextAmount,
          data: {
            ...smData,
            original_amount_irr: Math.round(baseStandard),
            is_free_shipping: isEligible,
            free_shipping_rule_id: isEligible ? eligibleRuleId : null,
          },
        })
      }
    }
  }

  if (
    updates.length > 0 &&
    typeof cartService.updateShippingMethods === "function"
  ) {
    await cartService.updateShippingMethods(updates)
    mutated = true
  }

  if (
    typeof cartService.updateCarts === "function" &&
    ((isEligible && cart.metadata?.free_shipping_rule_id !== eligibleRuleId) ||
      (!isEligible && cart.metadata?.free_shipping_rule_id))
  ) {
    await cartService
      .updateCarts(cartId, {
        metadata: {
          ...(cart.metadata ?? {}),
          free_shipping_rule_id: isEligible ? eligibleRuleId : null,
          free_shipping_applied: isEligible,
        },
      })
      .catch(() => undefined)
    mutated = true
  }

  return mutated
}

/**
 * Idempotently increments `FreeShippingRule.used_count` when an order completes
 * with an active free-shipping rule.
 */
export async function incrementFreeShippingRuleUsage(
  scope: MedusaContainer,
  orderId: string,
  ruleId?: string | null
): Promise<void> {
  if (!orderId || !ruleId) {
    return
  }

  let promotionService: any = null
  let orderService: any = null
  try {
    promotionService = scope.resolve<any>(Modules.PROMOTION)
    orderService = scope.resolve<any>(Modules.ORDER)
  } catch {
    return
  }

  if (typeof promotionService?.updateFreeShippingRules !== "function") {
    return
  }

  await withFreeShippingRuleLock(String(ruleId), async () => {
    const order = await orderService?.retrieveOrder?.(orderId).catch(() => null)
    if (order?.metadata?.free_shipping_usage_recorded) {
      return
    }

    const rules = await promotionService
      .listFreeShippingRules?.({ id: ruleId })
      .catch(() => [])
    const rule = Array.isArray(rules) ? rules[0] : null
    if (!rule) {
      return
    }

    const currentUsed = Math.max(
      0,
      Number(rule.used_count ?? rule.metadata?.used_count ?? 0)
    )
    const usageLimit = Number(
      rule.usage_limit ?? rule.metadata?.usage_limit ?? 0
    )
    if (
      Number.isFinite(usageLimit) &&
      usageLimit > 0 &&
      currentUsed >= usageLimit
    ) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Free shipping rule usage limit has been reached."
      )
    }

    const nextUsedCount = currentUsed + 1
    await promotionService.updateFreeShippingRules({
      id: rule.id,
      used_count: nextUsedCount,
      metadata: {
        ...(rule.metadata ?? {}),
        used_count: nextUsedCount,
      },
    })

    if (order && typeof orderService?.updateOrders === "function") {
      await orderService
        .updateOrders(orderId, {
          metadata: {
            ...(order.metadata ?? {}),
            free_shipping_usage_recorded: true,
            free_shipping_rule_id: rule.id,
          },
        })
        .catch(() => undefined)
    }
  })
}
