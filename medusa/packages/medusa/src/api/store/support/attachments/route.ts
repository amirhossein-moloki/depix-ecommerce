import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { MedusaError } from "@medusajs/framework/utils"
import { stageTicketAttachment } from "../../../admin/tickets/helpers"

/**
 * Customer endpoint to stage a support ticket attachment (JPG, PNG, WebP, PDF only; no SVG/HTML).
 */
export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to upload ticket attachment."
    )
  }

  const file = (req as any).file
  if (!file || !file.buffer) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Attachment file is required (multipart/form-data field 'file')"
    )
  }

  const staged = stageTicketAttachment({
    originalname: file.originalname,
    mimetype: file.mimetype,
    size: file.size,
    buffer: file.buffer,
    owner_id: customerId,
    owner_type: "customer",
  })

  const attachmentSummary = {
    attachment_id: staged.attachment_id,
    original_filename: staged.original_filename,
    mime_type: staged.mime_type,
    file_size: staged.file_size,
  }

  return res.status(201).json({
    ...attachmentSummary,
    attachment: attachmentSummary,
  })
}
