import { z } from "@medusajs/framework/zod"

export const SendOtpRequest = z.object({
  phone: z.string().trim().min(1, "Phone number is required").max(32),
})
export type SendOtpRequestType = z.infer<typeof SendOtpRequest>

export const VerifyOtpRequest = z.object({
  phone: z.string().trim().min(1, "Phone number is required").max(32),
  code: z.string().trim().min(1, "OTP code is required").max(16),
})
export type VerifyOtpRequestType = z.infer<typeof VerifyOtpRequest>
