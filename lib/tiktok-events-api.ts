import { createHash } from 'node:crypto'

import { TIKTOK_PIXEL_ID } from '@/lib/tiktok-pixel-config'

/**
 * TikTok Events API (v1.3) — the server-side half of the Purchase conversion.
 *
 * Only `Purchase` is reported here. Every other funnel event stays browser-side
 * (`lib/tiktokPixel.ts`), deliberately: the browser events carry no `event_id`,
 * because a second add-to-cart is a real second event, so mirroring them
 * server-side would double-count rather than deduplicate.
 *
 * ## Deduplication contract
 *
 * TikTok collapses a browser event and a server event into one when the pixel
 * id, the event name and the `event_id` all match. All three are made to agree
 * by construction:
 *
 *   - **pixel id** — `TIKTOK_PIXEL_ID`, the one constant both sides import.
 *   - **event name** — the literal string `Purchase`. The browser sends the
 *     same literal (not the `CompletePayment` alias) precisely so this holds
 *     without relying on alias resolution, which TikTok does not document.
 *   - **event_id** — the bare order number, from `buildTikTokOrderEventId`.
 *
 * ## Where the wire format came from
 *
 * TikTok's documentation portal serves a JavaScript shell to a plain fetch
 * (verified on three separate doc URLs), and the Events Manager "Events API
 * Configuration" screen lists *Payload Helper labels*, not wire names — it says
 * `phone_number` and `callback`, where v1.3 actually wants `user.phone` and
 * `user.ttclid`. The field names and the hashing rules below were therefore
 * taken from Segment's production `tiktok-conversions` destination
 * (segmentio/action-destinations, `reportWebEvent/{utils,formatter}.ts`), which
 * is written against the real API, and are flagged as such so nobody "corrects"
 * them back to the portal's labels.
 *
 * Reference (needs a browser):
 *   https://business-api.tiktok.com/portal/docs/report-app-web-offline-or-crm-events/v1.3
 */

const TIKTOK_EVENTS_API_URL = 'https://business-api.tiktok.com/open_api/v1.3/event/track/'

/** `event_source` for a website conversion. The others are app, offline, crm. */
const EVENT_SOURCE_WEB = 'web'

/** The only event this module sends. Must equal the browser pixel's literal. */
export const TIKTOK_SERVER_EVENT_NAME = 'Purchase'

/** How long to wait on TikTok before giving up and leaving the webhook alone. */
const REQUEST_TIMEOUT_MS = 5000

// ── Config ───────────────────────────────────────────────────────────────────

/**
 * The access token, generated in Events Manager → Events API Configuration.
 *
 * NOT `NEXT_PUBLIC_`, and that is the guard: Next.js only inlines
 * `NEXT_PUBLIC_*` variables into client bundles, so this reads as `undefined`
 * in a browser and the credential cannot leak even if something imports this
 * module from a client component. `node:crypto` above would fail such a build
 * loudly as well.
 *
 * This module deliberately does NOT `import 'server-only'`, which would be the
 * stricter guard, because that package throws when it is resolved outside the
 * `react-server` condition — including under `npm test`, which runs
 * `node --import tsx --test` with no conditions. The payload builder is the
 * part of this integration with no feedback loop (see
 * `lib/tiktok-events-api.test.ts`), so keeping it testable under the project's
 * standard runner is worth more than the second guard. The module that holds
 * the Prisma queries, `lib/tiktok-purchase-report.ts`, does use it.
 */
export function getTikTokAccessToken(): string | undefined {
  return process.env.TIKTOK_EVENTS_API_ACCESS_TOKEN?.trim() || undefined
}

/**
 * Optional test code from Events Manager → Test Events.
 *
 * When set, TikTok routes the event to the Test Events view instead of
 * counting it as a real conversion — which is how to verify this integration
 * without polluting campaign data. Unset in normal operation.
 */
function getTestEventCode(): string | undefined {
  return process.env.TIKTOK_EVENTS_API_TEST_EVENT_CODE?.trim() || undefined
}

export function isTikTokEventsApiConfigured(): boolean {
  return Boolean(getTikTokAccessToken() && TIKTOK_PIXEL_ID)
}

// ── Hashing ──────────────────────────────────────────────────────────────────

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Already a 64-char hex digest? Then it must not be hashed again. */
function looksHashed(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value)
}

function hashOnce(value: string): string {
  return looksHashed(value) ? value.toLowerCase() : sha256Hex(value)
}

/**
 * Email → `sha256(lowercase(trim(email)))`.
 *
 * Unlike the browser pixel, where the SDK hashes for us, the Events API wants
 * the digest already computed. This is the one asymmetry between the two halves
 * most likely to be "simplified" into a bug.
 */
export function hashTikTokEmail(email: string | null | undefined): string | undefined {
  const trimmed = email?.trim().toLowerCase()
  if (!trimmed) return undefined
  return hashOnce(trimmed)
}

/**
 * Phone → `sha256('+' + digits)`, truncated to 15 characters before hashing.
 *
 * The normalisation is TikTok's: strip every non-digit, prepend a single `+`,
 * cap at 15 characters (E.164's maximum). The caller should pass something
 * already in E.164 — `normalizeIsraelPhoneInput` — because stripping non-digits
 * from a bare local number would produce `+0504487979`, which matches nobody.
 */
export function hashTikTokPhone(phone: string | null | undefined): string | undefined {
  const raw = phone?.trim()
  if (!raw) return undefined
  if (looksHashed(raw)) return raw.toLowerCase()

  const digits = raw.replace(/[^0-9]/g, '')
  if (!digits) return undefined

  return sha256Hex(`+${digits}`.substring(0, 15))
}

/**
 * External id → `sha256(lowercase(trim(id)))`.
 *
 * The lower-casing is why `buildTikTokIdentifyPayload` lower-cases the browser
 * copy as well; see the note there. Both sides must present the same string.
 */
export function hashTikTokExternalId(id: string | null | undefined): string | undefined {
  const trimmed = id?.trim().toLowerCase()
  if (!trimmed) return undefined
  return hashOnce(trimmed)
}

/** Name/zip → whitespace removed, lower-cased, then hashed. */
function hashTikTokNamePart(value: string | null | undefined): string | undefined {
  const normalized = value?.replace(/\s/g, '').toLowerCase()
  if (!normalized) return undefined
  return hashOnce(normalized)
}

/**
 * City/state/country are sent in PLAIN, stripped of non-alphanumerics and
 * lower-cased — they are explicitly not hashed, unlike the names and zip above.
 * That asymmetry is TikTok's, not a mistake here.
 */
function normalizeTikTokAddressPart(value: string | null | undefined): string | undefined {
  const normalized = value?.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
  return normalized || undefined
}

// ── Payload ──────────────────────────────────────────────────────────────────

export interface TikTokServerLineItem {
  /** Catalogue feed id — `buildCatalogFeedId`. */
  contentId?: string
  name?: string
  /** PER UNIT, in major units (shekels). */
  price?: number
  quantity?: number
}

export interface TikTokPurchaseInput {
  /** Order number: the `order_id` property and the dedup `event_id`. */
  orderNumber: string
  /** The confirmed charge, delivery fee included. Major units. */
  value: number
  currency: string
  items: TikTokServerLineItem[]
  /** When the payment was confirmed. Defaults to now. */
  eventTime?: Date
  user: {
    email?: string | null
    /** Should already be E.164. */
    phone?: string | null
    externalId?: string | null
    firstName?: string | null
    lastName?: string | null
    city?: string | null
    state?: string | null
    country?: string | null
    zip?: string | null
    /** Captured in the browser — see lib/tiktok-attribution.ts. */
    ttclid?: string | null
    ttp?: string | null
    ip?: string | null
    userAgent?: string | null
  }
  /** The page the shopper paid from. */
  url?: string | null
}

interface TikTokApiUser {
  email?: string[]
  phone?: string[]
  external_id?: string[]
  first_name?: string
  last_name?: string
  city?: string
  state?: string
  country?: string
  zip_code?: string
  ttclid?: string
  ttp?: string
  ip?: string
  user_agent?: string
}

interface TikTokApiContent {
  content_id?: string
  content_type: 'product'
  content_name?: string
  price?: number
  quantity?: number
}

export interface TikTokApiPayload {
  event_source: typeof EVENT_SOURCE_WEB
  event_source_id: string
  test_event_code?: string
  data: Array<{
    event: string
    /** Unix time in SECONDS. Milliseconds are silently wrong. */
    event_time: number
    event_id: string
    user: TikTokApiUser
    properties: {
      contents: TikTokApiContent[]
      content_type: 'product'
      currency: string
      value: number
      order_id: string
    }
    page?: { url: string }
    limited_data_use: boolean
  }>
}

function round2(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined
  return Math.round(value * 100) / 100
}

/**
 * Build the request body. Pure and exported so the whole shape is unit-tested
 * without a token or a network call — which matters, because a misnamed field
 * is accepted with a 200 by some of TikTok's validators and simply fails to
 * match later.
 */
export function buildTikTokPurchasePayload(input: TikTokPurchaseInput): TikTokApiPayload {
  const { user } = input

  const apiUser: TikTokApiUser = {}

  // email / phone / external_id are ARRAYS of hex digests, not strings. A bare
  // string here is the single most likely shape mistake.
  const email = hashTikTokEmail(user.email)
  if (email) apiUser.email = [email]

  const phone = hashTikTokPhone(user.phone)
  if (phone) apiUser.phone = [phone]

  const externalId = hashTikTokExternalId(user.externalId)
  if (externalId) apiUser.external_id = [externalId]

  const firstName = hashTikTokNamePart(user.firstName)
  if (firstName) apiUser.first_name = firstName

  const lastName = hashTikTokNamePart(user.lastName)
  if (lastName) apiUser.last_name = lastName

  const zip = hashTikTokNamePart(user.zip)
  if (zip) apiUser.zip_code = zip

  const city = normalizeTikTokAddressPart(user.city)
  if (city) apiUser.city = city

  const state = normalizeTikTokAddressPart(user.state)
  if (state) apiUser.state = state

  const country = normalizeTikTokAddressPart(user.country)
  if (country) apiUser.country = country

  if (user.ttclid?.trim()) apiUser.ttclid = user.ttclid.trim()
  if (user.ttp?.trim()) apiUser.ttp = user.ttp.trim()
  if (user.ip?.trim()) apiUser.ip = user.ip.trim()
  if (user.userAgent?.trim()) apiUser.user_agent = user.userAgent.trim()

  const contents: TikTokApiContent[] = (input.items || []).reduce<TikTokApiContent[]>(
    (acc, item) => {
      const contentId = item.contentId?.trim()
      if (!contentId) return acc

      const content: TikTokApiContent = { content_id: contentId, content_type: 'product' }
      if (item.name) content.content_name = item.name

      const quantity =
        typeof item.quantity === 'number' && Number.isFinite(item.quantity)
          ? Math.max(1, Math.round(item.quantity))
          : 1
      content.quantity = quantity

      const price = typeof item.price === 'number' ? round2(item.price) : undefined
      if (price !== undefined) content.price = price

      acc.push(content)
      return acc
    },
    []
  )

  const testEventCode = getTestEventCode()
  const eventTime = input.eventTime ?? new Date()

  const payload: TikTokApiPayload = {
    event_source: EVENT_SOURCE_WEB,
    event_source_id: TIKTOK_PIXEL_ID,
    ...(testEventCode ? { test_event_code: testEventCode } : {}),
    data: [
      {
        event: TIKTOK_SERVER_EVENT_NAME,
        // SECONDS. `getTime()` is milliseconds; dividing is not optional.
        event_time: Math.floor(eventTime.getTime() / 1000),
        event_id: input.orderNumber,
        user: apiUser,
        properties: {
          contents,
          content_type: 'product',
          currency: input.currency || 'ILS',
          value: round2(input.value) ?? 0,
          order_id: input.orderNumber,
        },
        ...(input.url?.trim() ? { page: { url: input.url.trim() } } : {}),
        // Israel is outside the jurisdictions LDU covers, and the site applies
        // no such restriction today. Sent explicitly rather than omitted so the
        // value is a decision on the record.
        limited_data_use: false,
      },
    ],
  }

  return payload
}

// ── Stored attribution ───────────────────────────────────────────────────────

/**
 * The TikTok block frozen onto `Order.paymentData`, and read back by the
 * webhook. Kept small and flat on purpose: it shares that JSON column with
 * `pointsToSpend` and the whole Cardcom transaction payload.
 */
export interface StoredTikTokAttribution {
  ttclid?: string
  ttp?: string
  externalId?: string
  url?: string
  ip?: string
  userAgent?: string
  /** ISO timestamp of a successful server-side report; the idempotency flag. */
  purchaseSentAt?: string
}

/** Client-supplied strings go into our own database — cap and clean them. */
function sanitize(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, maxLength)
}

/**
 * The shopper's IP and user agent, read from the request THEY made.
 *
 * Must be called on `/api/payments/create-low-profile`, never in the Cardcom
 * webhook: there these headers describe Cardcom's server, and attributing every
 * order to one data-centre IP is worse for matching than sending nothing.
 *
 * `x-forwarded-for` is a comma-separated chain with the client first; Vercel
 * sets it on every request.
 */
export function readTikTokRequestContext(headers: Headers): { ip?: string; userAgent?: string } {
  const forwardedFor = headers.get('x-forwarded-for')
  const ip = forwardedFor?.split(',')[0]?.trim() || headers.get('x-real-ip')?.trim() || undefined

  return {
    ip: sanitize(ip, 64),
    userAgent: sanitize(headers.get('user-agent'), 512),
  }
}

/**
 * Combine what the browser reported with what the request itself proves, ready
 * to store. Returns undefined when there is nothing worth keeping, so an order
 * does not carry an empty object around.
 */
export function buildTikTokOrderAttribution(
  clientAttribution: { ttclid?: string; ttp?: string; externalId?: string; url?: string } | undefined,
  headers: Headers
): StoredTikTokAttribution | undefined {
  const { ip, userAgent } = readTikTokRequestContext(headers)

  const stored: StoredTikTokAttribution = {
    ttclid: sanitize(clientAttribution?.ttclid, 256),
    ttp: sanitize(clientAttribution?.ttp, 256),
    externalId: sanitize(clientAttribution?.externalId, 128),
    url: sanitize(clientAttribution?.url, 1024),
    ip,
    userAgent,
  }

  for (const key of Object.keys(stored) as Array<keyof StoredTikTokAttribution>) {
    if (stored[key] === undefined) delete stored[key]
  }

  return Object.keys(stored).length > 0 ? stored : undefined
}

// ── Send ─────────────────────────────────────────────────────────────────────

export interface TikTokSendResult {
  sent: boolean
  /** TikTok's own response code: 0 is success. */
  code?: number
  message?: string
  /** Why it was not even attempted, when that is the case. */
  skipped?: 'no-token' | 'no-contents'
}

/**
 * POST one `Purchase` to the Events API.
 *
 * Never throws. The caller is a payment webhook: an analytics failure must
 * leave the order, the invoice and the confirmation email completely alone, so
 * every outcome comes back as a value and the result is logged rather than
 * raised.
 *
 * A non-zero `code` in a 200 response is a *failure* — TikTok reports payload
 * rejections that way rather than with an HTTP status — so the return value
 * distinguishes the two and the caller only records success on `code === 0`.
 */
export async function sendTikTokPurchaseEvent(
  input: TikTokPurchaseInput
): Promise<TikTokSendResult> {
  const accessToken = getTikTokAccessToken()
  if (!accessToken) {
    return { sent: false, skipped: 'no-token' }
  }

  const payload = buildTikTokPurchasePayload(input)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    const response = await fetch(TIKTOK_EVENTS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Exactly this header name — not Authorization, not a Bearer prefix.
        'Access-Token': accessToken,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })

    const body = (await response.json().catch(() => null)) as
      | { code?: number; message?: string }
      | null

    const code = typeof body?.code === 'number' ? body.code : undefined
    const message = typeof body?.message === 'string' ? body.message : undefined

    return { sent: response.ok && code === 0, code, message }
  } catch (error) {
    return {
      sent: false,
      message: error instanceof Error ? error.message : 'unknown error',
    }
  } finally {
    clearTimeout(timeout)
  }
}
