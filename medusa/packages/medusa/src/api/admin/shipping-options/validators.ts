import {
  PricingRuleOperator,
  RuleOperator,
  ShippingOptionPriceType as ShippingOptionPriceTypeEnum,
} from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"
import { booleanString } from "../../utils/common-validators"
import {
  createFindParams,
  createOperatorMap,
  createSelectParams,
} from "../../utils/validators"
import { isDefined } from "@medusajs/utils"

export type AdminGetShippingOptionParamsType = z.infer<
  typeof AdminGetShippingOptionParams
>
export const AdminGetShippingOptionParams = createSelectParams()

export type AdminGetShippingOptionsParamsType = z.infer<
  typeof AdminGetShippingOptionsParams
>
export const AdminGetShippingOptionsParams = createFindParams({
  offset: 0,
  limit: 20,
}).merge(
  z.object({
    id: z.union([z.string(), z.array(z.string())]).optional(),
    q: z.string().optional(),
    service_zone_id: z.union([z.string(), z.array(z.string())]).optional(),
    shipping_profile_id: z.union([z.string(), z.array(z.string())]).optional(),
    provider_id: z.union([z.string(), z.array(z.string())]).optional(),
    stock_location_id: z.union([z.string(), z.array(z.string())]).optional(),
    is_return: booleanString().optional(),
    admin_only: booleanString().optional(),
    shipping_option_type_id: z
      .union([z.string(), z.array(z.string())])
      .optional(),
    created_at: createOperatorMap().optional(),
    updated_at: createOperatorMap().optional(),
    deleted_at: createOperatorMap().optional(),
  })
)

/**
 * SHIPPING OPTIONS RULES
 */
export type AdminGetShippingOptionRuleParamsType = z.infer<
  typeof AdminGetShippingOptionRuleParams
>
export const AdminGetShippingOptionRuleParams = createSelectParams()

export type AdminCreateShippingOptionRuleType = z.infer<
  typeof AdminCreateShippingOptionRule
>
export const AdminCreateShippingOptionRule = z
  .object({
    operator: z.nativeEnum(RuleOperator),
    attribute: z.string(),
    value: z.string().or(z.array(z.string())),
  })
  .strict()

export type AdminUpdateShippingOptionRuleType = z.infer<
  typeof AdminUpdateShippingOptionRule
>
export const AdminUpdateShippingOptionRule = z
  .object({
    id: z.string(),
    operator: z.nativeEnum(RuleOperator),
    attribute: z.string(),
    value: z.string().or(z.array(z.string())),
  })
  .strict()

/**
 * SHIPPING OPTIONS
 */

export const AdminCreateShippingOptionTypeObject = z
  .object({
    label: z.string(),
    description: z.string().optional(),
    code: z.string(),
  })
  .strict()

const AdminPriceRules = z.array(
  z.object({
    attribute: z.literal("item_total"),
    operator: z.nativeEnum(PricingRuleOperator),
    value: z.number(),
  })
)

// eslint-disable-next-line max-len
export const AdminCreateShippingOptionPriceWithCurrency = z
  .object({
    currency_code: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{3}$/, "currency_code must be a 3-letter ISO code"),
    amount: z.number().nonnegative(),
    rules: AdminPriceRules.optional(),
  })
  .strict()

export const AdminCreateShippingOptionPriceWithRegion = z
  .object({
    region_id: z.string(),
    amount: z.number().nonnegative(),
    rules: AdminPriceRules.optional(),
  })
  .strict()

export const AdminUpdateShippingOptionPriceWithCurrency = z
  .object({
    id: z.string().optional(),
    currency_code: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{3}$/, "currency_code must be a 3-letter ISO code")
      .optional(),
    amount: z.number().nonnegative().optional(),
    rules: AdminPriceRules.optional(),
  })
  .strict()

export const AdminUpdateShippingOptionPriceWithRegion = z
  .object({
    id: z.string().optional(),
    region_id: z.string().optional(),
    amount: z.number().nonnegative().optional(),
    rules: AdminPriceRules.optional(),
  })
  .strict()

export const AdminCreateShippingOption = z
  .object({
    name: z.string().min(1),
    service_zone_id: z.string().optional(),
    shipping_profile_id: z.string().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    price_type: z.nativeEnum(ShippingOptionPriceTypeEnum).optional(),
    provider_id: z.string().optional(),
    type: AdminCreateShippingOptionTypeObject.optional(),
    type_id: z.string().optional(),
    prices: AdminCreateShippingOptionPriceWithCurrency.or(
      AdminCreateShippingOptionPriceWithRegion
    )
      .array()
      .optional(),
    amount_irr: z.number().nonnegative().optional(),
    price_unit: z.enum(["irr", "irt"]).optional(),
    estimated_days: z.string().nullish(),
    description: z.string().nullish(),
    is_active: z.boolean().optional(),
    is_return: z.boolean().optional(),
    rules: AdminCreateShippingOptionRule.array().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((data) => !(isDefined(data.type_id) && isDefined(data.type)), {
    message: "Only one of 'type' or 'type_id' can be provided, not both",
    path: ["type_id", "type"],
  })
  .refine(
    (data) =>
      (Array.isArray(data.prices) && data.prices.length > 0) ||
      isDefined(data.amount_irr) ||
      data.price_type === ShippingOptionPriceTypeEnum.CALCULATED,
    {
      message: "Either 'prices' or 'amount_irr' must be provided",
      path: ["prices"],
    }
  )

export type AdminUpdateShippingOptionType = z.infer<
  typeof AdminUpdateShippingOption
>
export const AdminUpdateShippingOption = z
  .object({
    name: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    price_type: z.nativeEnum(ShippingOptionPriceTypeEnum).optional(),
    provider_id: z.string().optional(),
    shipping_profile_id: z.string().optional(),
    type: AdminCreateShippingOptionTypeObject.optional(),
    type_id: z.string().optional(),
    prices: AdminUpdateShippingOptionPriceWithCurrency.or(
      AdminUpdateShippingOptionPriceWithRegion
    )
      .array()
      .optional(),
    amount_irr: z.number().nonnegative().optional(),
    price_unit: z.enum(["irr", "irt"]).optional(),
    estimated_days: z.string().nullish(),
    description: z.string().nullish(),
    is_active: z.boolean().optional(),
    is_return: z.boolean().optional(),
    rules: AdminUpdateShippingOptionRule.or(AdminCreateShippingOptionRule)
      .array()
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(
    (data) => {
      const hasType = isDefined(data.type)
      const hasTypeId = isDefined(data.type_id)

      if (!hasType && !hasTypeId) {
        return true
      }

      return hasType !== hasTypeId
    },
    {
      message: "Only one of 'type' or 'type_id' can be provided",
      path: ["type_id", "type"],
    }
  )
