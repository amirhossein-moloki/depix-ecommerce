import * as crypto from "crypto"
import * as fs from "fs"
import * as path from "path"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"

export type NormalizedTicketStatus =
  | "open"
  | "in_progress"
  | "waiting_for_customer"
  | "answered"
  | "resolved"
  | "closed"

export type NormalizedTicketPriority = "low" | "normal" | "high"

const STATUS_ALIASES: Record<string, NormalizedTicketStatus> = {
  open: "open",
  in_progress: "in_progress",
  waiting_for_customer: "waiting_for_customer",
  waiting_on_customer: "waiting_for_customer",
  answered: "answered",
  resolved: "resolved",
  closed: "closed",
}

const PRIORITY_ALIASES: Record<string, NormalizedTicketPriority> = {
  low: "low",
  normal: "normal",
  medium: "normal",
  high: "high",
  urgent: "high",
}

export function normalizeTicketStatus(rawStatus: string): NormalizedTicketStatus {
  const key = String(rawStatus || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")

  const normalized = STATUS_ALIASES[key]
  if (!normalized) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Invalid ticket status '${rawStatus}'.`
    )
  }
  return normalized
}

export function normalizeTicketPriority(rawPriority: string): NormalizedTicketPriority {
  const key = String(rawPriority || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")

  const normalized = PRIORITY_ALIASES[key]
  if (!normalized) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Invalid ticket priority '${rawPriority}'.`
    )
  }
  return normalized
}

const MAX_TICKET_ATTACHMENT_BYTES = 10 * 1024 * 1024

export type SafeAttachmentMimeType =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "application/pdf"

export function detectSafeAttachmentMimeType(
  buffer: Buffer,
  declaredMime?: string,
  filename?: string
): SafeAttachmentMimeType {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Attachment file is empty or invalid."
    )
  }
  if (buffer.length > MAX_TICKET_ATTACHMENT_BYTES) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Attachment file exceeds maximum allowed size of 10MB."
    )
  }

  const lowerMime = String(declaredMime || "").toLowerCase().trim()
  const lowerExt = path.extname(String(filename || "")).toLowerCase()
  const scanText = buffer.toString("latin1").toLowerCase()

  if (
    lowerMime.includes("svg") ||
    lowerMime.includes("html") ||
    lowerMime.includes("xml") ||
    lowerExt === ".svg" ||
    lowerExt === ".html" ||
    lowerExt === ".htm" ||
    lowerExt === ".xhtml" ||
    lowerExt === ".php" ||
    lowerExt === ".js" ||
    lowerExt === ".mjs" ||
    /<\s*(script|iframe|object|embed|svg|html)\b|<\?php|<!doctype\s+html/i.test(
      scanText
    )
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "SVG, HTML, XML, and active script attachments are not allowed."
    )
  }

  let detected: SafeAttachmentMimeType | null = null
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    detected = "image/jpeg"
  } else if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    detected = "image/png"
  } else if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    detected = "image/webp"
  } else if (
    buffer.length >= 5 &&
    buffer.subarray(0, 5).toString("ascii") === "%PDF-"
  ) {
    detected = "application/pdf"
  }

  if (!detected) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Unsupported file content. Allowed formats: JPG, PNG, WebP, PDF."
    )
  }

  const allowedExtensionsByMime: Record<SafeAttachmentMimeType, string[]> = {
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
    "application/pdf": [".pdf"],
  }
  if (lowerExt && !allowedExtensionsByMime[detected].includes(lowerExt)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `File extension '${lowerExt}' does not match detected content type '${detected}'.`
    )
  }

  const normalizedDeclaredMime =
    lowerMime === "image/jpg" ? "image/jpeg" : lowerMime
  if (normalizedDeclaredMime && normalizedDeclaredMime !== detected) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Declared MIME type '${declaredMime}' does not match file signature '${detected}'.`
    )
  }

  return detected
}

export function formatTicketAttachment(
  att: any,
  audience: "store" | "admin" = "store"
) {
  if (!att || typeof att !== "object") {
    return att
  }
  const { storage_path: _hiddenPath, ...safe } = att
  const prefix = audience === "admin" ? "/admin" : "/store"
  const downloadUrl = att.id
    ? `${prefix}/ticket-attachments/${att.id}/download`
    : (att.url ?? null)

  return {
    ...safe,
    url: downloadUrl,
    download_url: downloadUrl,
  }
}

export function formatTicketMessage<T extends Record<string, any>>(
  msg: T,
  audience?: "store" | "admin"
): T {
  if (!msg || typeof msg !== "object") {
    return msg
  }
  const resolvedAudience: "store" | "admin" =
    audience === "admin" ? "admin" : "store"
  const normalizedSenderType =
    msg.sender_type === "user" ? "admin" : msg.sender_type
  const senderName =
    msg.sender_name ?? msg.metadata?.sender_name ?? null
  const isInternal = Boolean(msg.is_internal_note ?? msg.is_internal ?? false)
  const formattedAttachments = Array.isArray(msg.attachments)
    ? msg.attachments.map((att: any) =>
        formatTicketAttachment(att, resolvedAudience)
      )
    : msg.attachments

  return {
    ...msg,
    sender_type: normalizedSenderType,
    sender_name: senderName,
    is_internal: isInternal,
    is_internal_note: isInternal,
    ...(formattedAttachments !== undefined
      ? { attachments: formattedAttachments }
      : {}),
  }
}

export function getTicketAttachmentsDir(): string {
  const dir = path.resolve(
    process.env.TICKET_ATTACHMENTS_DIR ||
      path.join(process.cwd(), "private-storage", "ticket-attachments")
  )
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function isPathWithinTicketAttachmentsDir(filePath: string): boolean {
  if (!filePath || typeof filePath !== "string") {
    return false
  }
  try {
    const baseDir = getTicketAttachmentsDir()
    const resolvedBase = fs.existsSync(baseDir)
      ? fs.realpathSync(baseDir)
      : path.resolve(baseDir)
    const candidate = fs.existsSync(filePath)
      ? fs.realpathSync(filePath)
      : path.resolve(filePath)
    return (
      candidate === resolvedBase ||
      candidate.startsWith(resolvedBase + path.sep)
    )
  } catch {
    return false
  }
}

export interface StagedAttachmentMeta {
  attachment_id: string
  original_filename: string
  storage_path: string
  mime_type: string
  file_size: number
  owner_id?: string | null
  owner_type?: "customer" | "user" | null
}

export function stageTicketAttachment(file: {
  originalname: string
  mimetype: string
  size: number
  buffer: Buffer
  owner_id?: string
  owner_type?: "customer" | "user"
}): StagedAttachmentMeta {
  const safeMime = detectSafeAttachmentMimeType(
    file.buffer,
    file.mimetype,
    file.originalname
  )
  const extByMime: Record<SafeAttachmentMimeType, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
  }

  const attachmentId = `tktatt_${crypto.randomBytes(10).toString("hex")}`
  const dir = getTicketAttachmentsDir()
  const baseOriginal = path
    .basename(file.originalname || "attachment")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
  const safeName = baseOriginal.toLowerCase().endsWith(extByMime[safeMime])
    ? baseOriginal
    : `${baseOriginal}${extByMime[safeMime]}`
  const storagePath = path.join(dir, `${attachmentId}_${safeName}`)
  const metaPath = path.join(dir, `${attachmentId}.meta.json`)

  fs.writeFileSync(storagePath, file.buffer)

  const meta: StagedAttachmentMeta = {
    attachment_id: attachmentId,
    original_filename: file.originalname || safeName,
    storage_path: storagePath,
    mime_type: safeMime,
    file_size: Number(file.size ?? file.buffer.length),
    owner_id: file.owner_id ?? null,
    owner_type: file.owner_type ?? null,
  }

  fs.writeFileSync(metaPath, JSON.stringify(meta))
  return meta
}

export function resolveStagedAttachments(
  attachmentIds: string[],
  expectedOwner?: { ownerId: string; ownerType?: "customer" | "user" }
): Array<{
  original_filename: string
  storage_path: string
  mime_type: string
  file_size: number
}> {
  const dir = getTicketAttachmentsDir()
  const uniqueIds = Array.from(
    new Set(
      attachmentIds
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        .map((id) => id.trim())
    )
  )

  const candidates: Array<{
    metaPath: string
    item: {
      original_filename: string
      storage_path: string
      mime_type: string
      file_size: number
    }
  }> = []

  for (const id of uniqueIds) {
    const safeId = path.basename(id)
    const metaPath = path.join(dir, `${safeId}.meta.json`)
    if (!fs.existsSync(metaPath)) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Staged attachment '${id}' not found`
      )
    }
    const meta = JSON.parse(
      fs.readFileSync(metaPath, "utf-8")
    ) as StagedAttachmentMeta

    if (!isPathWithinTicketAttachmentsDir(meta.storage_path)) {
      throw new MedusaError(
        MedusaError.Types.FORBIDDEN,
        "Invalid attachment storage path."
      )
    }

    if (expectedOwner) {
      if (
        !meta.owner_id ||
        meta.owner_id !== expectedOwner.ownerId ||
        (expectedOwner.ownerType &&
          meta.owner_type &&
          meta.owner_type !== expectedOwner.ownerType)
      ) {
        throw new MedusaError(
          MedusaError.Types.FORBIDDEN,
          "You are not authorized to attach this file."
        )
      }
    }

    if (!fs.existsSync(meta.storage_path)) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Staged attachment binary for '${id}' was not found.`
      )
    }

    candidates.push({
      metaPath,
      item: {
        original_filename: meta.original_filename,
        storage_path: meta.storage_path,
        mime_type: meta.mime_type,
        file_size: meta.file_size,
      },
    })
  }

  const resolved: Array<{
    original_filename: string
    storage_path: string
    mime_type: string
    file_size: number
  }> = []

  for (const entry of candidates) {
    const consumingPath = `${entry.metaPath}.consuming.${crypto.randomBytes(4).toString("hex")}`
    try {
      fs.renameSync(entry.metaPath, consumingPath)
      fs.unlinkSync(consumingPath)
    } catch {
      throw new MedusaError(
        MedusaError.Types.CONFLICT,
        "Staged attachment has already been attached or is unavailable."
      )
    }
    resolved.push(entry.item)
  }

  return resolved
}

function safeResolve<T = any>(scope: any, key: string): T | null {
  try {
    return scope?.resolve?.(key) ?? null
  } catch {
    return null
  }
}

function extractCustomerRows(res: any): any[] {
  if (Array.isArray(res)) {
    return res
  }
  if (Array.isArray(res?.rows)) {
    return res.rows
  }
  return []
}

function extractCustomerName(customer: any): string | null {
  if (!customer || typeof customer !== "object") {
    return null
  }
  const fullName = [customer.first_name, customer.last_name]
    .filter(Boolean)
    .join(" ")
    .trim()
  if (fullName) {
    return fullName
  }
  const metaFullName =
    typeof customer.metadata?.full_name === "string"
      ? customer.metadata.full_name.trim()
      : ""
  if (metaFullName) {
    return metaFullName
  }
  const metaName =
    typeof customer.metadata?.name === "string"
      ? customer.metadata.name.trim()
      : ""
  if (metaName) {
    return metaName
  }
  const companyName =
    typeof customer.company_name === "string" ? customer.company_name.trim() : ""
  if (companyName) {
    return companyName
  }
  return null
}

function extractCustomerPhone(customer: any): string | null {
  if (!customer || typeof customer !== "object") {
    return null
  }
  const phone =
    typeof customer.phone === "string" ? customer.phone.trim() : ""
  if (phone) {
    return phone
  }
  const metaPhone =
    typeof customer.metadata?.phone === "string"
      ? customer.metadata.phone.trim()
      : ""
  if (metaPhone) {
    return metaPhone
  }
  const metaMobile =
    typeof customer.metadata?.mobile === "string"
      ? customer.metadata.mobile.trim()
      : ""
  if (metaMobile) {
    return metaMobile
  }
  return null
}

/**
 * Batch-enriches tickets with `customer_id`, `customer_name`, `customer_phone`,
 * and `assigned_to_id` without N+1 queries.
 */
export async function enrichTicketsWithCustomer<T extends Record<string, any>>(
  scope: any,
  tickets: T[]
): Promise<T[]> {
  if (!Array.isArray(tickets) || tickets.length === 0) {
    return []
  }

  const customerIds = Array.from(
    new Set(
      tickets
        .map((ticket) => {
          const cid = ticket?.customer_id ?? ticket?.user_id
          return typeof cid === "string" ? cid.trim() : ""
        })
        .filter(Boolean)
    )
  )

  const customerMap = new Map<string, any>()
  const customerService = safeResolve<any>(scope, Modules.CUSTOMER)

  if (customerIds.length > 0 && customerService) {
    if (typeof customerService.listCustomers === "function") {
      try {
        const customers = extractCustomerRows(
          await customerService.listCustomers(
            { id: customerIds },
            { take: customerIds.length }
          )
        )
        for (const customer of customers) {
          if (customer?.id) {
            customerMap.set(customer.id, customer)
          }
        }
      } catch {
        // Ignore and try query fallback below
      }
    } else if (typeof customerService.retrieveCustomer === "function") {
      const retrieved = await Promise.all(
        customerIds.map((id) =>
          customerService.retrieveCustomer(id).catch(() => null)
        )
      )
      for (const customer of retrieved) {
        if (customer?.id) {
          customerMap.set(customer.id, customer)
        }
      }
    }
  }

  const missingIds = customerIds.filter((id) => !customerMap.has(id))
  if (missingIds.length > 0) {
    const query = safeResolve<any>(scope, ContainerRegistrationKeys.QUERY)
    if (typeof query?.graph === "function") {
      try {
        const result = await query.graph({
          entity: "customer",
          fields: [
            "id",
            "first_name",
            "last_name",
            "phone",
            "email",
            "company_name",
            "metadata",
          ],
          filters: { id: missingIds },
        })
        const customers = Array.isArray(result?.data) ? result.data : []
        for (const customer of customers) {
          if (customer?.id) {
            customerMap.set(customer.id, customer)
          }
        }
      } catch {
        // Ignore customer lookup errors when query graph cannot resolve customer
      }
    }
  }

  return tickets.map((ticket) => {
    const rawCustomerId = ticket?.customer_id ?? ticket?.user_id ?? null
    const resolvedCustomerId =
      typeof rawCustomerId === "string"
        ? rawCustomerId.trim() || null
        : rawCustomerId
    const customer = resolvedCustomerId
      ? customerMap.get(resolvedCustomerId)
      : undefined
    const metaName =
      typeof ticket?.metadata?.customer_name === "string"
        ? ticket.metadata.customer_name.trim() || null
        : null
    const metaPhone =
      typeof ticket?.metadata?.customer_phone === "string"
        ? ticket.metadata.customer_phone.trim() || null
        : null

    return {
      ...ticket,
      customer_id: resolvedCustomerId,
      customer_name:
        ticket?.customer_name ?? extractCustomerName(customer) ?? metaName,
      customer_phone:
        ticket?.customer_phone ?? extractCustomerPhone(customer) ?? metaPhone,
      assigned_to_id: ticket?.assigned_to_id ?? ticket?.assigned_to ?? null,
    }
  })
}

export async function enrichTicketWithCustomer<T extends Record<string, any>>(
  scope: any,
  ticket: T
): Promise<T> {
  if (!ticket || typeof ticket !== "object") {
    return ticket
  }
  const [enriched] = await enrichTicketsWithCustomer(scope, [ticket])
  return enriched
}
