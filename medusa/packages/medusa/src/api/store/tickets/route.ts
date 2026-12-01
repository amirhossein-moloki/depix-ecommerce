import { createTicketWorkflow } from "@medusajs/core-flows"
import { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import {
  enrichTicketsWithCustomer,
  enrichTicketWithCustomer,
  resolveStagedAttachments,
} from "../../admin/tickets/helpers"

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to view tickets"
    )
  }

  const ticketService = req.scope.resolve(Modules.TICKET) as any

  const limit = Math.min(parseInt((req.query.limit as string) || "20", 10), 100)
  const offset = parseInt((req.query.offset as string) || "0", 10)
  const status = req.query.status as string
  const category_id = req.query.category_id as string
  const q = req.query.q as string

  const filters: Record<string, any> = {
    user_id: customerId,
  }

  if (status) {
    filters.status = status
  }
  if (category_id) {
    filters.category_id = category_id
  }
  if (q && q.trim()) {
    const searchTerm = q.trim()
    filters.$or = [
      { ticket_number: { $ilike: `%${searchTerm}%` } },
      { subject: { $ilike: `%${searchTerm}%` } },
    ]
  }

  const [tickets, count] = await ticketService.listAndCountTickets(filters, {
    skip: offset,
    take: limit,
    order: { created_at: "DESC" },
    relations: ["category"],
  })

  const enrichedTickets = await enrichTicketsWithCustomer(
    req.scope,
    tickets || []
  )

  res.json({
    tickets: enrichedTickets,
    count,
    offset,
    limit,
  })
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customerId = req.auth_context?.actor_id
  if (!customerId) {
    throw new MedusaError(
      MedusaError.Types.UNAUTHORIZED,
      "Authentication required to create a ticket"
    )
  }

  const body = req.body as any
  const {
    category_id,
    subject,
    message,
    order_id,
    product_id,
    priority,
    attachments,
    attachment_ids,
  } = body || {}

  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (att && typeof att === "object" && "storage_path" in att) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "Direct storage_path in attachments is not allowed. Upload files via /store/support/attachments and pass attachment_ids."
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

  const resolvedAttachments =
    normalizedAttachmentIds.length > 0
      ? resolveStagedAttachments(normalizedAttachmentIds, {
          ownerId: customerId,
          ownerType: "customer",
        })
      : []

  const { result: ticket } = await createTicketWorkflow(req.scope).run({
    input: {
      user_id: customerId,
      category_id,
      subject,
      message,
      order_id: order_id || null,
      product_id: product_id || null,
      priority: priority || "normal",
      attachments: resolvedAttachments,
    },
  })

  res.status(201).json({
    ticket: await enrichTicketWithCustomer(req.scope, ticket),
  })
}
