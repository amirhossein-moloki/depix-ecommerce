import {
  BatchMethodResponse,
  MedusaContainer,
  ShippingOptionRuleDTO,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  promiseAll,
  RuleOperator,
  ShippingOptionPriceType as ShippingOptionPriceTypeEnum,
} from "@medusajs/framework/utils"

export function normalizeAdminShippingAmountToIrr(
  amount: number,
  unit: "irr" | "irt" = "irr"
): number {
  const numeric = Number(amount)
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Shipping amount must be a non-negative number."
    )
  }
  return unit === "irt" ? Math.round(numeric * 10) : Math.round(numeric)
}

export function extractBooleanRuleValue(
  rules: any[] | undefined,
  attribute: string
): boolean | null {
  if (!Array.isArray(rules)) {
    return null
  }
  const matched = rules.find((r: any) => r?.attribute === attribute)
  if (!matched) {
    return null
  }
  const rawValue =
    matched.value ?? matched.values?.[0]?.value ?? matched.values?.[0]
  if (rawValue === true || rawValue === "true") {
    return true
  }
  if (rawValue === false || rawValue === "false") {
    return false
  }
  return null
}

export function formatAdminShippingOption(option: any) {
  if (!option) {
    return option
  }
  const prices = Array.isArray(option.prices) ? option.prices : []
  const irrPrice =
    prices.find(
      (p: any) => String(p?.currency_code || "").toLowerCase() === "irr"
    ) ?? prices[0]
  const amountIrr =
    irrPrice?.amount !== undefined && irrPrice?.amount !== null
      ? Number(irrPrice.amount)
      : null
  const metadata = (option.metadata ?? {}) as Record<string, any>
  const enabledInStore = extractBooleanRuleValue(
    option.rules,
    "enabled_in_store"
  )
  const isReturnRule = extractBooleanRuleValue(option.rules, "is_return")

  return {
    ...option,
    amount_irr: amountIrr,
    estimated_days: metadata.estimated_days ?? null,
    description: metadata.description ?? option.type?.description ?? null,
    is_active:
      metadata.is_active !== undefined
        ? metadata.is_active !== false
        : enabledInStore !== false,
    is_return: isReturnRule === true,
  }
}

export function upsertBooleanShippingOptionRules(
  existingRules: any[] = [],
  incomingRules: any[] | undefined,
  flags: { is_return?: boolean; is_active?: boolean }
): any[] | undefined {
  const shouldInject =
    flags.is_return !== undefined || flags.is_active !== undefined
  if (!shouldInject && incomingRules === undefined) {
    return undefined
  }

  const base = Array.isArray(incomingRules)
    ? incomingRules.map((r) => ({ ...r }))
    : (existingRules ?? []).map((r) => ({
        ...(r.id ? { id: r.id } : {}),
        attribute: r.attribute,
        operator: r.operator ?? RuleOperator.EQ,
        value: r.value ?? r.values?.[0]?.value ?? "true",
      }))

  const setRule = (attribute: string, value: boolean) => {
    const strVal = value ? "true" : "false"
    const idx = base.findIndex((r) => r.attribute === attribute)
    if (idx >= 0) {
      base[idx] = { ...base[idx], operator: RuleOperator.EQ, value: strVal }
    } else {
      base.push({
        attribute,
        operator: RuleOperator.EQ,
        value: strVal,
      })
    }
  }

  if (flags.is_return !== undefined) {
    setRule("is_return", Boolean(flags.is_return))
  }
  if (flags.is_active !== undefined) {
    setRule("enabled_in_store", Boolean(flags.is_active))
  }

  return base
}

export async function resolveDefaultShippingOptionRefs(
  scope: MedusaContainer,
  input: Record<string, any>
): Promise<Record<string, any>> {
  const payload = { ...input }
  const priceUnit: "irr" | "irt" =
    payload.price_unit === "irt" ? "irt" : "irr"

  const {
    amount_irr,
    price_unit: _ignoredUnit,
    estimated_days,
    description,
    is_active,
    is_return,
    ...rest
  } = payload

  const cleanPayload: Record<string, any> = {
    ...rest,
    price_type: rest.price_type ?? ShippingOptionPriceTypeEnum.FLAT,
  }

  // Merge convenience display/activation fields into metadata
  if (
    estimated_days !== undefined ||
    description !== undefined ||
    is_active !== undefined
  ) {
    const mergedMeta: Record<string, any> = {
      ...(rest.metadata ?? {}),
    }
    if (estimated_days !== undefined) mergedMeta.estimated_days = estimated_days
    if (description !== undefined) mergedMeta.description = description
    if (is_active !== undefined) mergedMeta.is_active = is_active
    cleanPayload.metadata = mergedMeta
  }

  // Convert prices from IRT -> IRR if price_unit === "irt" or currency_code === "irt", or synthesize from amount_irr
  if (Array.isArray(rest.prices)) {
    cleanPayload.prices = rest.prices.map((p: any) => {
      const rawCurrency =
        typeof p?.currency_code === "string"
          ? p.currency_code.trim().toLowerCase()
          : undefined
      const isIrtCurrency = rawCurrency === "irt"
      const normalizedCurrency = isIrtCurrency ? "irr" : rawCurrency
      const effectiveUnit: "irr" | "irt" = isIrtCurrency ? "irt" : priceUnit
      return {
        ...p,
        ...(normalizedCurrency !== undefined
          ? { currency_code: normalizedCurrency }
          : {}),
        ...(p?.amount !== undefined
          ? { amount: normalizeAdminShippingAmountToIrr(p.amount, effectiveUnit) }
          : {}),
      }
    })
  } else if (amount_irr !== undefined) {
    cleanPayload.prices = [
      {
        currency_code: "irr",
        amount: normalizeAdminShippingAmountToIrr(amount_irr, priceUnit),
      },
    ]
  }

  const nextRules = upsertBooleanShippingOptionRules([], rest.rules, {
    is_return,
    is_active,
  })
  if (nextRules !== undefined) {
    cleanPayload.rules = nextRules
  }

  if (!cleanPayload.type && !cleanPayload.type_id) {
    const safeCode =
      String(cleanPayload.name || "standard")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || `method_${Date.now()}`
    cleanPayload.type = {
      label: String(cleanPayload.name || "Standard"),
      description:
        typeof description === "string"
          ? description
          : String(cleanPayload.name || "Standard shipping"),
      code: safeCode,
    }
  }

  if (
    cleanPayload.service_zone_id &&
    cleanPayload.shipping_profile_id &&
    cleanPayload.provider_id
  ) {
    return cleanPayload
  }

  let query: any = null
  try {
    query = scope.resolve<any>(ContainerRegistrationKeys.QUERY)
  } catch {
    query = null
  }
  let fulfillmentService: any = null
  try {
    fulfillmentService = scope.resolve<any>(Modules.FULFILLMENT)
  } catch {
    fulfillmentService = null
  }

  if (!cleanPayload.service_zone_id) {
    let zoneId: string | undefined
    if (query?.graph) {
      const { data: zones } = await query
        .graph({ entity: "service_zone", fields: ["id"] })
        .catch(() => ({ data: [] }))
      zoneId = zones?.[0]?.id
    }
    if (!zoneId && fulfillmentService?.listServiceZones) {
      const zones = await fulfillmentService
        .listServiceZones({}, { take: 1 })
        .catch(() => [])
      zoneId = zones?.[0]?.id
    }
    if (!zoneId) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "No service zone is configured; provide 'service_zone_id' or create a service zone first."
      )
    }
    cleanPayload.service_zone_id = zoneId
  }

  if (!cleanPayload.shipping_profile_id) {
    let profiles: any[] = []
    if (query?.graph) {
      const { data } = await query
        .graph({ entity: "shipping_profile", fields: ["id", "type"] })
        .catch(() => ({ data: [] }))
      profiles = data ?? []
    }
    if (!profiles.length && fulfillmentService?.listShippingProfiles) {
      profiles = await fulfillmentService
        .listShippingProfiles({}, { take: 10 })
        .catch(() => [])
    }
    const defaultProfile =
      profiles.find((p: any) => p?.type === "default") ?? profiles[0]
    if (!defaultProfile?.id) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "No shipping profile found; provide 'shipping_profile_id'."
      )
    }
    cleanPayload.shipping_profile_id = defaultProfile.id
  }

  if (!cleanPayload.provider_id) {
    let providers: any[] = []
    if (query?.graph) {
      const { data } = await query
        .graph({
          entity: "fulfillment_provider",
          fields: ["id", "is_enabled"],
        })
        .catch(() => ({ data: [] }))
      providers = data ?? []
    }
    if (!providers.length && fulfillmentService?.listFulfillmentProviders) {
      providers = await fulfillmentService
        .listFulfillmentProviders({}, { take: 10 })
        .catch(() => [])
    }
    const enabled = providers.filter((p: any) => p?.is_enabled !== false)
    const manualProvider =
      enabled.find((p: any) => p?.id === "manual_manual") ??
      enabled[0] ??
      providers[0]
    cleanPayload.provider_id = manualProvider?.id ?? "manual_manual"
  }

  return cleanPayload
}

export const refetchShippingOption = async (
  shippingOptionId: string,
  scope: MedusaContainer,
  fields: string[]
) => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "shipping_option",
    filters: { id: shippingOptionId },
    fields: fields,
  })

  return data[0]
}

export const refetchBatchRules = async (
  batchResult: BatchMethodResponse<ShippingOptionRuleDTO>,
  scope: MedusaContainer,
  fields: string[]
) => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  let created = Promise.resolve<ShippingOptionRuleDTO[]>([])
  let updated = Promise.resolve<ShippingOptionRuleDTO[]>([])

  if (batchResult.created.length) {
    created = query
      .graph({
        entity: "shipping_option_rule",
        filters: { id: batchResult.created.map((p) => p.id) },
        fields: fields,
      })
      .then(({ data }) => data)
  }

  if (batchResult.updated.length) {
    updated = query
      .graph({
        entity: "shipping_option_rule",
        filters: { id: batchResult.updated.map((p) => p.id) },
        fields: fields,
      })
      .then(({ data }) => data)
  }

  const [createdRes, updatedRes] = await promiseAll([created, updated])
  return {
    created: createdRes,
    updated: updatedRes,
    deleted: {
      ids: batchResult.deleted,
      object: "shipping_option_rule",
      deleted: true,
    },
  }
}
