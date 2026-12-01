import { defineConfig } from "@medusajs/framework/utils"

const redisUrl = process.env.REDIS_URL || process.env.MEDUSA_REDIS_URL

if (
  process.env.NODE_ENV === "production" &&
  (!process.env.JWT_SECRET ||
    process.env.JWT_SECRET === "supersecret" ||
    !process.env.COOKIE_SECRET ||
    process.env.COOKIE_SECRET === "supersecret")
) {
  console.error(
    "[SECURITY CRITICAL] JWT_SECRET or COOKIE_SECRET is using an insecure default in production."
  )
}

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/depix_db",
    redisUrl,
    http: {
      storeCors: process.env.STORE_CORS || "http://localhost:8000",
      adminCors: process.env.ADMIN_CORS || "http://localhost:7000,http://localhost:7001,http://localhost:5173",
      authCors: process.env.AUTH_CORS || "http://localhost:7000,http://localhost:7001,http://localhost:5173",
      jwtSecret: process.env.JWT_SECRET || "supersecret",
      cookieSecret: process.env.COOKIE_SECRET || "supersecret",
      authMethodsPerActor: {
        user: ["emailpass"],
        customer: ["phone"],
      },
    },
  },
  admin: {
    disable: process.env.DISABLE_MEDUSA_ADMIN === "true",
  },
  modules: [
    ...(redisUrl
      ? [
          {
            resolve: "@medusajs/medusa/cache-redis",
            options: { redisUrl },
          },
          {
            resolve: "@medusajs/medusa/locking",
            options: {
              providers: [
                {
                  id: "locking-redis",
                  resolve: "@medusajs/medusa/locking-redis",
                  is_default: true,
                  options: { redisUrl },
                },
              ],
            },
          },
        ]
      : []),
    {
      key: "walletModuleService",
      resolve: "@medusajs/wallet",
    },
    {
      key: "brand",
      resolve: "@medusajs/brand",
    },
    {
      key: "invoice",
      resolve: "@medusajs/invoice",
    },
    {
      key: "price_alert",
      resolve: "@medusajs/price-alert",
    },
    {
      key: "media",
      resolve: "@medusajs/media",
    },
    {
      key: "size_guide",
      resolve: "@medusajs/size-guide",
    },
    {
      key: "banner",
      resolve: "@medusajs/banner",
    },
    {
      key: "payment",
      resolve: "@medusajs/payment",
      options: {
        providers: [
          {
            resolve: "@medusajs/payment-wallet",
            id: "pp_wallet",
          },
        ],
      },
    },
  ],
})
