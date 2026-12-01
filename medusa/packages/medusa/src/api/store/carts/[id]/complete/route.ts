import { cancelOrderWorkflow, completeCartWorkflowId } from "@medusajs/core-flows"
import { prepareRetrieveQuery } from "@medusajs/framework"
import {
  AuthenticatedMedusaRequest,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import {
  assertCartObjectOwnership,
  reconcileStaleCartPromotions,
  refetchCart,
} from "../../helpers"
import { defaultStoreCartFields } from "../../query-config"
import { deductInventoryForCompletedOrder } from "../../../payments/inventory-deduction"
import {
  incrementFreeShippingRuleUsage,
  recalculateCartShippingAndFreeShipping,
} from "../../../shipping-options/free-shipping"

function isConflictOrLockFailure(err: any): boolean {
  if (!err || typeof err !== "object") {
    return false
  }
  const msg = String(err.message ?? "").toLowerCase()
  return (
    err.type === MedusaError.Types.CONFLICT ||
    err.code === MedusaError.Codes.INSUFFICIENT_INVENTORY ||
    err.code === "55P03" ||
    err.code === "40P01" ||
    err.code === "40001" ||
    msg.includes("failed to acquire lock") ||
    msg.includes("deadlock")
  )
}

export const POST = async (
  req: MedusaRequest<{}, HttpTypes.SelectParams>,
  res: MedusaResponse<HttpTypes.StoreCompleteCartResponse>
) => {
  const cart_id = req.params.id
  const authContext = (req as AuthenticatedMedusaRequest).auth_context

  let preCart: any = null
  try {
    const cartService = req.scope.resolve<any>(Modules.CART)
    preCart = await cartService
      ?.retrieveCart?.(cart_id, {
        relations: ["items", "shipping_address", "shipping_methods"],
      })
      .catch(() => null)
  } catch {
    preCart = null
  }

  if (preCart) {
    assertCartObjectOwnership(preCart, authContext)
    await reconcileStaleCartPromotions(req.scope, preCart).catch(() => false)
    await recalculateCartShippingAndFreeShipping(req.scope, cart_id, {
      strictTabrizAddress: true,
    })
  }

  const we = req.scope.resolve(Modules.WORKFLOW_ENGINE)

  const { errors, result, transaction } = await we.run(completeCartWorkflowId, {
    input: { id: cart_id },
    throwOnError: false,
  })

  if (!transaction.hasFinished()) {
    throw new MedusaError(
      MedusaError.Types.CONFLICT,
      "Cart is already being completed by another request"
    )
  }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  // When an error occurs on the workflow, its potentially got to with cart validations, payments
  // or inventory checks. Return the cart here along with errors for the consumer to take more action
  // and fix them
  if (errors?.[0]) {
    const error = errors[0].error
    if (isConflictOrLockFailure(error)) {
      throw new MedusaError(
        MedusaError.Types.CONFLICT,
        error.message || "موجودی کالا برای تکمیل سفارش کافی نیست.",
        error.code || MedusaError.Codes.INSUFFICIENT_INVENTORY
      )
    }

    const statusOKErrors: string[] = [
      MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      MedusaError.Types.PAYMENT_REQUIRES_MORE_ERROR,
    ]

    // If we end up with errors outside of statusOKErrors, it means that the cart is not in a state to be
    // completed. In these cases, we return a 400.
    const cartReq = await prepareRetrieveQuery(
      {},
      {
        defaults: defaultStoreCartFields,
      },
      req as MedusaRequest
    )
    const cart = await refetchCart(
      cart_id,
      req.scope,
      cartReq.remoteQueryConfig.fields
    )

    if (!statusOKErrors.includes(error?.type)) {
      throw error
    }

    res.status(200).json({
      type: "cart",
      cart,
      error: {
        message: error.message,
        name: error.name,
        type: error.type,
      },
    })
    return
  }

  if (result?.id) {
    try {
      await deductInventoryForCompletedOrder(req.scope, result.id)
    } catch (err: any) {
      try {
        await cancelOrderWorkflow(req.scope).run({
          input: { order_id: result.id },
        })
      } catch {
        try {
          const orderService = req.scope.resolve<any>(Modules.ORDER)
          await orderService?.cancelOrders?.([result.id])
        } catch {
          // Best-effort compensation if order cancellation fails
        }
      }

      if (isConflictOrLockFailure(err)) {
        throw new MedusaError(
          MedusaError.Types.CONFLICT,
          err.message || "موجودی کالا برای تکمیل سفارش کافی نیست.",
          err.code || MedusaError.Codes.INSUFFICIENT_INVENTORY
        )
      }
      throw err
    }

    const freeShippingRuleId =
      preCart?.metadata?.free_shipping_rule_id ||
      (Array.isArray(preCart?.shipping_methods)
        ? preCart.shipping_methods.find(
            (sm: any) => sm?.data?.is_free_shipping && sm?.data?.free_shipping_rule_id
          )?.data?.free_shipping_rule_id
        : undefined)
    if (freeShippingRuleId) {
      await incrementFreeShippingRuleUsage(
        req.scope,
        result.id,
        String(freeShippingRuleId)
      ).catch(() => undefined)
    }
  }

  const { data } = await query.graph({
    entity: "order",
    fields: req.queryConfig.fields,
    filters: { id: result.id },
  })

  res.status(200).json({
    type: "order",
    order: data[0],
  })
}
