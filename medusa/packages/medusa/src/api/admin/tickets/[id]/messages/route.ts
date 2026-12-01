import { addTicketMessageWorkflow } from "@medusajs/core-flows"
import { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { formatTicketMessage, resolveStagedAttachments } from "../../helpers"

async function resolveAdminDisplayName(
  scope: AuthenticatedMedusaRequest["scope"],
  actorId: string
): Promise<string | null> {
  if (!actorId || actorId === "admin") {
    return "Admin"
  }
  try {
    const userService = scope.resolve<any>(Modules.USER)
    const user = await userService?.retrieveUser?.(actorId).catch(() => null)
    if (user) {
      const metaName =
        typeof user.metadata?.name === "string" ? user.metadata.name.trim() : ""
      if (metaName) {
        return metaName
      }
      const fullName = [user.first_name, user.last_name]
        .filter(Boolean)
        .join(" ")
        .trim()
      return fullName || user.email || "Admin"
    }
  } catch {
    // Ignore when user module is unavailable in isolated unit tests
  }
  return "Admin"
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const actorId =
    req.auth_context?.actor_id || req.auth_context?.auth_identity_id || "admin"
  const ticketId = req.params.id
  const body = req.body as any
  const {
    message,
    is_internal_note,
    is_internal,
    attachments = [],
    attachment_ids = [],
  } = body || {}
  const resolvedInternal = Boolean(is_internal_note ?? is_internal ?? false)

  if (!message || !String(message).trim()) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Message content is required"
    )
  }

  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (att && typeof att === "object" && "storage_path" in att) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "Direct storage_path in attachments is not allowed. Upload files via /admin/ticket-attachments and pass attachment_ids."
        )
      }
    }
  }

  const normalizedAttachmentIds: string[] = [
    ...(Array.isArray(attachment_ids) ? attachment_ids : []),
    ...(Array.isArray(attachments)
      ? attachments
          .map((a: any) =>
            typeof a === "string" ? a : a?.attachment_id ?? a?.id
          )
          .filter(Boolean)
      : []),
  ]

  const allAttachments =
    normalizedAttachmentIds.length > 0
      ? resolveStagedAttachments(normalizedAttachmentIds, {
          ownerId: actorId,
          ownerType: "user",
        })
      : []

  const senderName = await resolveAdminDisplayName(req.scope, actorId)

  const { result: ticketMessage } = await addTicketMessageWorkflow(
    req.scope
  ).run({
    input: {
      ticket_id: ticketId,
      sender_id: actorId,
      sender_type: "user",
      message,
      is_internal_note: resolvedInternal,
      attachments: allAttachments,
      metadata: {
        sender_name: senderName,
        sender_type: "admin",
      },
    } as any,
  })

  res.status(201).json({
    message: formatTicketMessage({
      ...ticketMessage,
      sender_id: ticketMessage?.sender_id ?? actorId,
      sender_name: ticketMessage?.sender_name ?? senderName,
    }),
  })
}
