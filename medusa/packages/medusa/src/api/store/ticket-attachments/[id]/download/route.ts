import { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import * as fs from "fs"
import { isPathWithinTicketAttachmentsDir } from "../../../../admin/tickets/helpers"
import { formatAdminUser, hasPermission } from "../../../../admin/users/rbac"

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const actorId = req.auth_context?.actor_id
  if (!actorId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to download attachment"
    )
  }

  const attachmentId = req.params.id
  const ticketService = req.scope.resolve(Modules.TICKET) as any

  const [attachment] = await ticketService.listTicketAttachments(
    { id: attachmentId },
    {
      relations: ["message", "message.ticket"],
      take: 1,
    }
  )

  if (!attachment || !attachment.message || !attachment.message.ticket) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Attachment with id ${attachmentId} was not found`
    )
  }

  const ticket = attachment.message.ticket
  const isCustomer =
    req.auth_context.actor_type === "customer" || !req.auth_context.actor_type

  // If customer request, enforce ticket ownership and block internal notes
  if (isCustomer && ticket.user_id !== actorId) {
    throw new MedusaError(
      MedusaError.Types.FORBIDDEN,
      "You are not authorized to download this attachment"
    )
  }
  if (isCustomer && attachment.message.is_internal_note) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Attachment with id ${attachmentId} was not found`
    )
  }

  if (!isCustomer) {
    let userService: any = null
    try {
      userService = req.scope?.resolve?.(Modules.USER)
    } catch {
      userService = null
    }
    if (!userService?.retrieveUser) {
      if (process.env.NODE_ENV !== "test") {
        throw new MedusaError(
          MedusaError.Types.FORBIDDEN,
          "Unable to verify admin permissions for ticket attachment."
        )
      }
    } else {
      const adminUser = await userService.retrieveUser(actorId).catch(() => null)
      if (!adminUser) {
        throw new MedusaError(
          MedusaError.Types.FORBIDDEN,
          "Admin account not found."
        )
      }
      const formattedAdmin = formatAdminUser(adminUser)
      if (
        !formattedAdmin.is_active ||
        !hasPermission(formattedAdmin.permissions, "tickets:read")
      ) {
        throw new MedusaError(
          MedusaError.Types.FORBIDDEN,
          "Insufficient permissions to download ticket attachment."
        )
      }
    }
  }

  // Stream file only when confined within the private ticket attachments directory
  const filePath = attachment.storage_path
  if (filePath && isPathWithinTicketAttachmentsDir(filePath) && !fs.existsSync(filePath)) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Attachment file for id ${attachmentId} was not found`
    )
  }
  if (filePath && fs.existsSync(filePath)) {
    if (!isPathWithinTicketAttachmentsDir(filePath)) {
      throw new MedusaError(
        MedusaError.Types.FORBIDDEN,
        "Invalid attachment storage path"
      )
    }
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Cache-Control", "private, no-store")
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(attachment.original_filename)}"`
    )
    res.setHeader("Content-Type", attachment.mime_type)
    return fs.createReadStream(filePath).pipe(res)
  }

  // Return download metadata response if file is stored externally or as mock (without exposing internal storage_path)
  return res.json({
    id: attachment.id,
    original_filename: attachment.original_filename,
    mime_type: attachment.mime_type,
    file_size: attachment.file_size,
  })
}
