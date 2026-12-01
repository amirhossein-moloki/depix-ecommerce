import { defineMiddlewares } from "../utils/define-middlewares"
import { adminApiKeyRoutesMiddlewares } from "./admin/api-keys/middlewares"
import { adminCampaignRoutesMiddlewares } from "./admin/campaigns/middlewares"
import { adminFreeShippingRuleRoutesMiddlewares } from "./admin/free-shipping-rules/middlewares"
import { adminClaimRoutesMiddlewares } from "./admin/claims/middlewares"
import { adminCollectionRoutesMiddlewares } from "./admin/collections/middlewares"
import { adminCurrencyRoutesMiddlewares } from "./admin/currencies/middlewares"
import { adminCustomerGroupRoutesMiddlewares } from "./admin/customer-groups/middlewares"
import { adminCustomerRoutesMiddlewares } from "./admin/customers/middlewares"
import { adminDraftOrderRoutesMiddlewares } from "./admin/draft-orders/middlewares"
import { adminExchangeRoutesMiddlewares } from "./admin/exchanges/middlewares"
import { adminFulfillmentProvidersRoutesMiddlewares } from "./admin/fulfillment-providers/middlewares"
import { adminFulfillmentSetsRoutesMiddlewares } from "./admin/fulfillment-sets/middlewares"
import { adminFulfillmentsRoutesMiddlewares } from "./admin/fulfillments/middlewares"
import { adminInventoryRoutesMiddlewares } from "./admin/inventory-items/middlewares"
import { adminCustomInventoryRoutesMiddlewares } from "./admin/inventory/middlewares"
import { adminInviteRoutesMiddlewares } from "./admin/invites/middlewares"
import { adminNotificationRoutesMiddlewares } from "./admin/notifications/middlewares"
import { adminOrderChangesRoutesMiddlewares } from "./admin/order-changes/middlewares"
import { adminOrderEditRoutesMiddlewares } from "./admin/order-edits/middlewares"
import { adminOrderRoutesMiddlewares } from "./admin/orders/middlewares"
import { adminPaymentCollectionsMiddlewares } from "./admin/payment-collections/middlewares"
import { adminPaymentRoutesMiddlewares } from "./admin/payments/middlewares"
import { adminPriceListsRoutesMiddlewares } from "./admin/price-lists/middlewares"
import { adminPricePreferencesRoutesMiddlewares } from "./admin/price-preferences/middlewares"
import { adminProductCategoryRoutesMiddlewares } from "./admin/product-categories/middlewares"
import { adminProductTagRoutesMiddlewares } from "./admin/product-tags/middlewares"
import { adminProductOptionRoutesMiddlewares } from "./admin/product-options/middlewares"
import { adminProductTypeRoutesMiddlewares } from "./admin/product-types/middlewares"
import { adminProductVariantRoutesMiddlewares } from "./admin/product-variants/middlewares"
import { adminProductRoutesMiddlewares } from "./admin/products/middlewares"
import { adminPromotionRoutesMiddlewares } from "./admin/promotions/middlewares"
import { adminPropertyLabelsMiddlewares } from "./admin/property-labels/middlewares"
import { adminRbacRoutesMiddlewares } from "./admin/rbac/middlewares"
import { adminReviewRoutesMiddlewares } from "./admin/reviews/middlewares"
import { adminRefundReasonsRoutesMiddlewares } from "./admin/refund-reasons/middlewares"
import { adminRegionRoutesMiddlewares } from "./admin/regions/middlewares"
import { adminReservationRoutesMiddlewares } from "./admin/reservations/middlewares"
import { adminReturnReasonRoutesMiddlewares } from "./admin/return-reasons/middlewares"
import { adminReturnRoutesMiddlewares } from "./admin/returns/middlewares"
import { adminSalesChannelRoutesMiddlewares } from "./admin/sales-channels/middlewares"
import { adminShippingOptionRoutesMiddlewares } from "./admin/shipping-options/middlewares"
import { adminShippingProfilesMiddlewares } from "./admin/shipping-profiles/middlewares"
import { adminStockLocationRoutesMiddlewares } from "./admin/stock-locations/middlewares"
import { adminStoreRoutesMiddlewares } from "./admin/stores/middlewares"
import { adminTaxProviderRoutesMiddlewares } from "./admin/tax-providers/middlewares"
import { adminTaxRateRoutesMiddlewares } from "./admin/tax-rates/middlewares"
import { adminTaxRegionRoutesMiddlewares } from "./admin/tax-regions/middlewares"
import { adminUploadRoutesMiddlewares } from "./admin/uploads/middlewares"
import { adminUserRoutesMiddlewares } from "./admin/users/middlewares"
import { columnRoutesMiddlewares } from "./admin/views/[entity]/columns/middlewares"
import { viewConfigurationRoutesMiddlewares } from "./admin/views/[entity]/configurations/middlewares"
import { layoutConfigurationRoutesMiddlewares } from "./admin/layouts/[zone]/configuration/middlewares"
import { layoutConfigurationListRoutesMiddlewares } from "./admin/layouts/configurations/middlewares"
import { entitiesRoutesMiddlewares } from "./admin/views/entities/middlewares"
import { adminWorkflowsExecutionsMiddlewares } from "./admin/workflows-executions/middlewares"
import { authRoutesMiddlewares } from "./auth/middlewares"
import { cloudRoutesMiddlewares } from "./cloud/middlewares"
import { hooksRoutesMiddlewares } from "./hooks/middlewares"
import { storeCartRoutesMiddlewares } from "./store/carts/middlewares"
import { storeCollectionRoutesMiddlewares } from "./store/collections/middlewares"
import { storeCurrencyRoutesMiddlewares } from "./store/currencies/middlewares"
import { storeCustomerRoutesMiddlewares } from "./store/customers/middlewares"
import { storeRoutesMiddlewares } from "./store/middlewares"
import { storeOrderRoutesMiddlewares } from "./store/orders/middlewares"
import { storePaymentCollectionsMiddlewares } from "./store/payment-collections/middlewares"
import { storePaymentRoutesMiddlewares } from "./store/payments/middlewares"
import { storePaymentProvidersMiddlewares } from "./store/payment-providers/middlewares"
import { storeProductCategoryRoutesMiddlewares } from "./store/product-categories/middlewares"
import { storeProductOptionRoutesMiddlewares } from "./store/product-options/middlewares"
import { storeProductTagRoutesMiddlewares } from "./store/product-tags/middlewares"
import { storeProductTypeRoutesMiddlewares } from "./store/product-types/middlewares"
import { storeProductVariantRoutesMiddlewares } from "./store/product-variants/middlewares"
import { storeProductRoutesMiddlewares } from "./store/products/middlewares"
import { storeProductReviewRoutesMiddlewares } from "./store/products/[id]/reviews/middlewares"
import { storeWishlistRoutesMiddlewares } from "./store/wishlist/middlewares"
import { storeComparisonRoutesMiddlewares } from "./store/comparison/middlewares"
import { storeStockAlertRoutesMiddlewares } from "./store/stock-alerts/middlewares"
import { storeProductStockAlertRoutesMiddlewares } from "./store/products/[id]/stock-alerts/middlewares"
import { adminStockAlertRoutesMiddlewares } from "./admin/stock-alerts/middlewares"
import { storePriceAlertRoutesMiddlewares } from "./store/price-alerts/middlewares"
import { storeProductPriceAlertRoutesMiddlewares } from "./store/products/[id]/price-alerts/middlewares"
import { adminPriceAlertRoutesMiddlewares } from "./admin/price-alerts/middlewares"
import { adminProductVideoRoutesMiddlewares } from "./admin/product-videos/middlewares"
import { storeRegionRoutesMiddlewares } from "./store/regions/middlewares"
import { storeReturnReasonRoutesMiddlewares } from "./store/return-reasons/middlewares"
import { storeShippingOptionRoutesMiddlewares } from "./store/shipping-options/middlewares"
import { adminShippingOptionTypeRoutesMiddlewares } from "./admin/shipping-option-types/middlewares"
import { adminIndexRoutesMiddlewares } from "./admin/index/middlewares"
import { adminSearchIndexRoutesMiddlewares } from "./admin/search-indexes/middlewares"
import { adminSearchRoutesMiddlewares } from "./admin/search/middlewares"
import { setSecretApiKeyContext } from "@medusajs/framework"
import { adminLocalesRoutesMiddlewares } from "./admin/locales/middlewares"
import { adminTranslationsRoutesMiddlewares } from "./admin/translations/middlewares"
import { adminInvoiceRoutesMiddlewares } from "./admin/invoices/middlewares"
import { adminSalesReportRoutesMiddlewares } from "./admin/reports/sales/middlewares"
import { adminMarginReportRoutesMiddlewares } from "./admin/reports/margin/middlewares"
import { adminTicketRoutesMiddlewares } from "./admin/tickets/middlewares"
import { adminBrandRoutesMiddlewares } from "./admin/brands/middlewares"
import { adminSizeGuideRoutesMiddlewares } from "./admin/size-guides/middlewares"
import { adminBannerRoutesMiddlewares } from "./admin/banners/middlewares"
import { storeBrandRoutesMiddlewares } from "./store/brands/middlewares"
import { adminCategoryRoutesMiddlewares } from "./admin/categories/middlewares"
import { storeCategoryRoutesMiddlewares } from "./store/categories/middlewares"
import { adminMediaRoutesMiddlewares } from "./admin/media/middlewares"
import { storeReviewMediaRoutesMiddlewares } from "./store/reviews/media/middlewares"
import { adminAuthRoutesMiddlewares } from "./admin/auth/middlewares"
import { enforceAdminRbac } from "./admin/users/rbac"
import { adminSettingsRoutesMiddlewares } from "./admin/settings/middlewares"
import { rejectBlockedCustomer } from "./utils/reject-blocked-customer"

export default defineMiddlewares([
  ...adminSettingsRoutesMiddlewares,
  ...storeBrandRoutesMiddlewares,
  ...adminBrandRoutesMiddlewares,
  ...adminSizeGuideRoutesMiddlewares,
  ...adminBannerRoutesMiddlewares,
  ...storeCategoryRoutesMiddlewares,
  ...adminCategoryRoutesMiddlewares,
  ...adminMediaRoutesMiddlewares,
  ...storeReviewMediaRoutesMiddlewares,
  {
    matcher: "/store*",
    middlewares: [rejectBlockedCustomer],
  },
  ...storeRoutesMiddlewares,
  {
    matcher: "/admin*",
    middlewares: [setSecretApiKeyContext, enforceAdminRbac],
  },
  ...adminAuthRoutesMiddlewares,
  ...adminCustomerGroupRoutesMiddlewares,
  ...adminCustomerRoutesMiddlewares,
  ...adminPropertyLabelsMiddlewares,
  ...adminPromotionRoutesMiddlewares,
  ...adminCampaignRoutesMiddlewares,
  ...adminFreeShippingRuleRoutesMiddlewares,
  ...storeCartRoutesMiddlewares,
  ...storeCustomerRoutesMiddlewares,
  ...storeCollectionRoutesMiddlewares,
  ...storeProductCategoryRoutesMiddlewares,
  ...storeProductOptionRoutesMiddlewares,
  ...storeProductTagRoutesMiddlewares,
  ...storeProductTypeRoutesMiddlewares,
  ...storePaymentProvidersMiddlewares,
  ...storePaymentRoutesMiddlewares,
  ...storeShippingOptionRoutesMiddlewares,
  ...storePaymentCollectionsMiddlewares,
  ...storeOrderRoutesMiddlewares,
  ...authRoutesMiddlewares,
  ...adminWorkflowsExecutionsMiddlewares,
  ...adminReturnRoutesMiddlewares,
  ...storeRegionRoutesMiddlewares,
  ...adminRegionRoutesMiddlewares,
  ...adminRbacRoutesMiddlewares,
  ...adminReviewRoutesMiddlewares,
  ...adminUserRoutesMiddlewares,
  ...adminInviteRoutesMiddlewares,
  ...adminTaxRateRoutesMiddlewares,
  ...adminTaxRegionRoutesMiddlewares,
  ...adminTranslationsRoutesMiddlewares,
  ...adminApiKeyRoutesMiddlewares,
  ...hooksRoutesMiddlewares,
  ...adminStoreRoutesMiddlewares,
  ...adminCurrencyRoutesMiddlewares,
  ...adminLocalesRoutesMiddlewares,
  ...storeCurrencyRoutesMiddlewares,
  ...adminProductRoutesMiddlewares,
  ...adminPaymentRoutesMiddlewares,
  ...adminPriceListsRoutesMiddlewares,
  ...adminPricePreferencesRoutesMiddlewares,
  ...adminInventoryRoutesMiddlewares,
  ...adminCustomInventoryRoutesMiddlewares,
  ...adminCollectionRoutesMiddlewares,
  ...adminShippingOptionRoutesMiddlewares,
  ...adminDraftOrderRoutesMiddlewares,
  ...adminSalesChannelRoutesMiddlewares,
  ...adminStockLocationRoutesMiddlewares,
  ...adminShippingOptionTypeRoutesMiddlewares,
  ...adminProductTypeRoutesMiddlewares,
  ...adminProductTagRoutesMiddlewares,
  ...adminProductOptionRoutesMiddlewares,
  ...adminUploadRoutesMiddlewares,
  ...adminFulfillmentSetsRoutesMiddlewares,
  ...adminNotificationRoutesMiddlewares,
  ...adminOrderRoutesMiddlewares,
  ...adminReservationRoutesMiddlewares,
  ...adminProductCategoryRoutesMiddlewares,
  ...adminShippingProfilesMiddlewares,
  ...adminFulfillmentsRoutesMiddlewares,
  ...adminFulfillmentProvidersRoutesMiddlewares,
  ...storeProductRoutesMiddlewares,
  ...storeProductReviewRoutesMiddlewares,
  ...storeWishlistRoutesMiddlewares,
  ...storeComparisonRoutesMiddlewares,
  ...storeStockAlertRoutesMiddlewares,
  ...storeProductStockAlertRoutesMiddlewares,
  ...adminStockAlertRoutesMiddlewares,
  ...storePriceAlertRoutesMiddlewares,
  ...storeProductPriceAlertRoutesMiddlewares,
  ...adminPriceAlertRoutesMiddlewares,
  ...adminProductVideoRoutesMiddlewares,
  ...storeProductVariantRoutesMiddlewares,
  ...storeReturnReasonRoutesMiddlewares,
  ...adminReturnReasonRoutesMiddlewares,
  ...adminClaimRoutesMiddlewares,
  ...adminRefundReasonsRoutesMiddlewares,
  ...adminExchangeRoutesMiddlewares,
  ...adminProductVariantRoutesMiddlewares,
  ...adminTaxProviderRoutesMiddlewares,
  ...adminOrderChangesRoutesMiddlewares,
  ...adminOrderEditRoutesMiddlewares,
  ...adminPaymentCollectionsMiddlewares,
  ...viewConfigurationRoutesMiddlewares,
  ...layoutConfigurationRoutesMiddlewares,
  ...layoutConfigurationListRoutesMiddlewares,
  ...entitiesRoutesMiddlewares,
  ...columnRoutesMiddlewares,
  ...adminIndexRoutesMiddlewares,
  ...adminSearchIndexRoutesMiddlewares,
  ...adminSearchRoutesMiddlewares,
  ...adminInvoiceRoutesMiddlewares,
  ...adminSalesReportRoutesMiddlewares,
  ...adminMarginReportRoutesMiddlewares,
  ...adminTicketRoutesMiddlewares,
  ...cloudRoutesMiddlewares,
])
