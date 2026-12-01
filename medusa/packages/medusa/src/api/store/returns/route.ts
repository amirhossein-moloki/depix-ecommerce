import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  ReturnStatus,
} from "@medusajs/framework/utils"
import { StoreSettingsService } from "../../admin/settings/services/store-settings-service"
import { formatReturnRequest, withReturnLock } from "./helpers"
import { StorePostReturnsReqSchemaType } from "./validators"

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    return res.status(401).json({
      type: "unauthorized",
      message: "Customer authentication required.",
    })
  }

  const orderService = req.scope.resolve<any>(Modules.ORDER)
  const skip =
    req.queryConfig?.pagination?.skip ?? req.validatedQuery?.offset ?? 0
  const take =
    req.queryConfig?.pagination?.take ?? req.validatedQuery?.limit ?? 20
  const statusFilter = req.validatedQuery?.status as string | undefined

  const [allReturns] = await orderService.listAndCountReturns(
    {},
    {
      relations: ["items", "order"],
      order: { created_at: "DESC" },
    }
  )

  const customerReturns = (allReturns ?? [])
    .map(formatReturnRequest)
    .filter((ret: any) => {
      if (ret.customer_id !== customerId) {
        return false
      }
      if (statusFilter && ret.status !== statusFilter) {
        return false
      }
      return true
    })

  const paged = customerReturns.slice(skip, skip + take)

  return res.json({
    returns: paged,
    count: customerReturns.length,
    offset: skip,
    limit: take,
  })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<StorePostReturnsReqSchemaType>,
  res: MedusaResponse
) => {
  const input = req.validatedBody
  const customerId = req.auth_context?.actor_id

  if (!customerId) {
    return res.status(401).json({
      type: "unauthorized",
      message: "Customer authentication required.",
    })
  }

  return await withReturnLock(`order:${input.order_id}`, async () => {
    const orderService = req.scope.resolve<any>(Modules.ORDER)
    const order = await orderService
      .retrieveOrder(input.order_id, {
        relations: ["items"],
      })
      .catch(() => null)

    if (!order) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Order '${input.order_id}' not found.`
      )
    }

    if (!order.customer_id || order.customer_id !== customerId) {
      return res.status(403).json({
        type: "forbidden",
        message: "You do not have permission to request a return for this order.",
      })
    }

    if (String(order.status || "").toLowerCase() === "canceled") {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Cannot create a return request for a canceled order."
      )
    }

    // Validate item membership and cumulative returnable quantities
    const orderItems = Array.isArray(order.items) ? order.items : []
    const orderItemsById = new Map<string, any>(
      orderItems.map((oi: any) => [String(oi.id), oi])
    )

    const existingReturns = await orderService
      .listReturns?.({ order_id: order.id }, { relations: ["items"] })
      .catch(() => [])
    const alreadyReturnedByLineId = new Map<string, number>()

    for (const prev of Array.isArray(existingReturns) ? existingReturns : []) {
      const prevStatus = String(
        prev?.metadata?.rma_status || prev?.status || ""
      ).toLowerCase()
      if (prevStatus === "canceled" || prevStatus === "rejected") {
        continue
      }
      for (const prevItem of prev?.items ?? []) {
        const lineId = String(prevItem?.item_id || prevItem?.item?.id || "")
        if (!lineId) continue
        alreadyReturnedByLineId.set(
          lineId,
          (alreadyReturnedByLineId.get(lineId) ?? 0) +
            (Number(prevItem?.quantity) || 0)
        )
      }
    }

    const requestedByLineId = new Map<string, number>()
    for (const reqItem of input.items) {
      const lineItemId = String(reqItem.line_item_id || reqItem.id || "")
      const orderItem = orderItemsById.get(lineItemId)
      if (!orderItem) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Order item '${lineItemId}' does not belong to order '${order.id}'.`
        )
      }

      const qty = Number(reqItem.quantity)
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Invalid return quantity for item '${lineItemId}'.`
        )
      }

      const totalRequested = (requestedByLineId.get(lineItemId) ?? 0) + qty
      requestedByLineId.set(lineItemId, totalRequested)

      const purchasedQty = Number(orderItem.quantity ?? 0)
      const alreadyReturned = alreadyReturnedByLineId.get(lineItemId) ?? 0
      if (alreadyReturned + totalRequested > purchasedQty) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Return quantity exceeds remaining returnable quantity for item '${lineItemId}'.`
        )
      }
    }

    // Fetch payment status and fulfillment delivery timestamps safely
    let deliveredAt: string | Date | null =
      order.fulfillments?.find((f: any) => f?.delivered_at)?.delivered_at ?? null
    let paymentStatus: string | undefined = order.payment_status
    let hasPaidCollection: boolean | null = null

    try {
      const query = req.scope.resolve<any>(ContainerRegistrationKeys.QUERY)
      if (typeof query?.graph === "function") {
        const { data: orderRows } = await query
          .graph({
            entity: "order",
            fields: [
              "id",
              "status",
              "payment_status",
              "fulfillments.delivered_at",
              "payment_collections.status",
              "payment_collections.captured_amount",
            ],
            filters: { id: order.id },
          })
          .catch(() => ({ data: [] }))
        const row = orderRows?.[0]
        if (row) {
          if (String(row.status || "").toLowerCase() === "canceled") {
            throw new MedusaError(
              MedusaError.Types.INVALID_DATA,
              "Cannot create a return request for a canceled order."
            )
          }
          if (!deliveredAt) {
            deliveredAt =
              row.fulfillments?.find((f: any) => f?.delivered_at)?.delivered_at ??
              null
          }
          if (row.payment_status !== undefined) {
            paymentStatus = row.payment_status
          }
          if (Array.isArray(row.payment_collections)) {
            hasPaidCollection = row.payment_collections.some(
              (pc: any) =>
                ["completed", "captured"].includes(
                  String(pc?.status || "").toLowerCase()
                ) || Number(pc?.captured_amount ?? 0) > 0
            )
          }
        }
      }
    } catch (e) {
      if (e instanceof MedusaError) {
        throw e
      }
    }

    if (
      paymentStatus !== undefined &&
      !["captured", "partially_captured", "paid", "partially_refunded"].includes(
        String(paymentStatus).toLowerCase()
      )
    ) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Order must be paid before requesting a return."
      )
    }
    if (paymentStatus === undefined && hasPaidCollection === false) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Order must be paid before requesting a return."
      )
    }

    if (!deliveredAt) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Order must be delivered before requesting a return."
      )
    }

    // Validate return window from StoreSettingsService (default 7 days)
    let returnWindowDays = 7
    let autoApproveReturns = false
    try {
      const settingsService = new StoreSettingsService(req.scope)
      const settings = await settingsService.getSettings()
      returnWindowDays = settings.returnWindowDays ?? 7
      autoApproveReturns = Boolean(settings.autoApproveReturns)

      if (!settingsService.isReturnEligible(deliveredAt, returnWindowDays)) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Return window of ${returnWindowDays} day(s) has expired for this order.`
        )
      }
    } catch (e) {
      if (e instanceof MedusaError) {
        throw e
      }
    }

    const rmaStatus = autoApproveReturns ? "approved" : "requested"
    const normalizedItems = input.items.map((item) => ({
      item_id: item.line_item_id || item.id!,
      quantity: item.quantity,
      reason_id: item.reason_id ?? null,
      note: item.note ?? input.description ?? null,
    }))

    const createdReturn = await orderService.createReturns({
      order_id: order.id,
      order_version: order.version ?? 1,
      status: ReturnStatus.REQUESTED,
      location_id: input.location_id ?? null,
      created_by: customerId,
      requested_at: new Date(),
      items: normalizedItems,
      metadata: {
        rma_status: rmaStatus,
        customer_id: customerId,
        reason: input.reason ?? null,
        description: input.description ?? input.note ?? null,
        evidence_urls: input.evidence_urls ?? [],
        return_window_days: returnWindowDays,
      },
    })

    const formatted = formatReturnRequest({
      ...createdReturn,
      items: createdReturn?.items ?? normalizedItems,
      order,
    })
    return res.status(201).json({
      return_request: formatted,
      return: formatted,
    })
  })
}
