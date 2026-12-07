'use client'

/**
 * OpenAI Ads Measurement Pixel (`oaiq`).
 *
 * The SDK stub itself is installed server-side, inline in <head>, by
 * `app/components/OpenAiPixelScript.tsx` — see that file for why it is not
 * loaded from here. This module is the only thing that ever *calls* it, and it
 * exists so that:
 *
 *   - no call site has to know the queue exists, or that the real
 *     `oaiq.min.js` may still be downloading (the stub buffers for us);
 *   - no call site can throw into a shopper's click handler. Every public
 *     function here is wrapped and returns a boolean rather than raising;
 *   - amounts cross the boundary exactly once, through `toMinorUnits`, so an
 *     agorot/shekel mix-up has one place to live rather than six;
 *   - consent is a single gate, and an event that consent blocked is *held*
 *     rather than dropped, which is what lets the purchase guard avoid marking
 *     an order as reported before it actually was.
 *
 * Docs: https://developers.openai.com/ads/measurement-pixel
 *       https://developers.openai.com/ads/supported-events
 */

import { buildCatalogFeedId } from '@/lib/catalog-feed-id'
import {
  OPENAI_PIXEL_ID,
  OPENAI_PIXEL_SDK_URL,
  isOpenAiPixelDebugEnabled,
} from '@/lib/openai-pixel-config'

export { OPENAI_PIXEL_ID, OPENAI_PIXEL_SDK_URL, isOpenAiPixelDebugEnabled }

// ── Types ────────────────────────────────────────────────────────────────────

/** Supported event names that the browser Pixel can send. */
export type OpenAiEventName =
  | 'page_viewed'
  | 'contents_viewed'
  | 'items_added'
  | 'checkout_started'
  | 'order_created'
  | 'lead_created'
  | 'registration_completed'
  | 'appointment_scheduled'
  | 'subscription_created'
  | 'trial_started'

/**
 * One entry of `contents[]`. Only the documented Pixel-supported fields are
 * modelled: `group_id` and `variant_dict` are Conversions-API-only and are
 * deliberately absent so they cannot be sent by accident.
 */
export interface OpenAiContent {
  /** Catalogue feed id — see lib/catalog-feed-id.ts. */
  id?: string
  name?: string
  content_type?: 'product' | 'page' | 'plan'
  /** Integer. */
  quantity?: number
  /** PER UNIT, in minor units (agorot). Integer. */
  amount?: number
  currency?: string
}

export interface OpenAiContentsEvent {
  type: 'contents'
  /** Value of the whole action, in minor units (agorot). Integer. */
  amount?: number
  currency?: string
  contents?: OpenAiContent[]
}

export interface OpenAiCustomerActionEvent {
  type: 'customer_action'
  amount?: number
  currency?: string
}

export type OpenAiEventData = OpenAiContentsEvent | OpenAiCustomerActionEvent

export interface OpenAiMeasureOptions {
  /**
   * Deduplication key. OpenAI collapses on (pixel id, event name, event_id) and
   * keeps the FIRST event it received, so this must be deterministic for a given
   * real-world action — not random per call.
   */
  event_id?: string
  opt_out?: boolean
}

type OaiqFn = (command: string, ...args: unknown[]) => void

declare global {
  interface Window {
    oaiq?: OaiqFn & { q?: unknown[] }
  }
}

// ── Money ────────────────────────────────────────────────────────────────────

/**
 * Shekels → agorot, as an integer. ₪449.90 becomes 44990.
 *
 * Rounded rather than truncated because the authoritative figures upstream are
 * floats produced by discount arithmetic (`useCartPricing`), where a total of
 * 449.9 can arrive as 449.89999999999998 — truncating that would under-report
 * by an agora on a meaningful share of orders.
 *
 * Returns undefined for anything that is not a usable amount, so a broken
 * number becomes an omitted field rather than `amount: NaN`, which would fail
 * validation at OpenAI and cost the whole event. Negative values are also
 * dropped: nothing in the supported taxonomy has a negative value.
 */
export function toMinorUnits(amount: number | string | null | undefined): number | undefined {
  if (amount === null || amount === undefined) return undefined

  const numeric =
    typeof amount === 'string' ? Number.parseFloat(amount.replace(/[^\d.-]/g, '')) : amount

  if (!Number.isFinite(numeric) || numeric < 0) return undefined

  return Math.round(numeric * 100)
}

function toPositiveInteger(value: number | string | null | undefined): number | undefined {
  const numeric = typeof value === 'string' ? Number.parseInt(value, 10) : value
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return undefined
  const rounded = Math.round(numeric)
  return rounded > 0 ? rounded : undefined
}

// ── Consent ──────────────────────────────────────────────────────────────────

/**
 * Mirrors the site's existing measurement tier.
 *
 * SAKO-OR has two, and the Pixel joins the Meta one: `lib/facebookPixel.ts`
 * loads unconditionally ("no consent required in Israel, just inform users"),
 * while Google Tag Manager waits for the cookie notice
 * (`DeferredAnalytics` + `hasCookieNoticeBeenSeen`). So the <head> snippet sets
 * `oaiq("consent", true)` before `init`, and `OpenAiPixelClient` tells this
 * module so on mount — the SDK already knows, but the flag and the buffer below
 * live here.
 *
 * The gate is still real rather than vestigial, for two reasons: it is one env
 * var away from the GTM tier (`isOpenAiPixelConsentRequired`), and it is what
 * guarantees the contract the purchase guard depends on — an event that was not
 * dispatched reports itself as not sent, so nothing can be marked as handled
 * before it actually was.
 */
let consentGranted = false

/**
 * Events measured before consent arrived. The SDK drops blocked events and does
 * not replay them, so holding them here is what keeps a conversion from being
 * lost on the deferred tier, where a first-time visitor's notice may not have
 * auto-dismissed yet. Bounded, because this is a buffer, not a queue with a
 * delivery guarantee.
 */
const pendingEvents: Array<{
  name: OpenAiEventName
  data: OpenAiEventData
  options?: OpenAiMeasureOptions
}> = []
const MAX_PENDING_EVENTS = 20

export function isOpenAiPixelConsentGranted(): boolean {
  return consentGranted
}

export function grantOpenAiPixelConsent(): void {
  if (typeof window === 'undefined' || consentGranted) return

  try {
    window.oaiq?.('consent', true)
  } catch (error) {
    debugWarn('consent grant failed', error)
    return
  }

  consentGranted = true

  const held = pendingEvents.splice(0, pendingEvents.length)
  for (const event of held) {
    dispatch(event.name, event.data, event.options)
  }
}

export function denyOpenAiPixelConsent(): void {
  if (typeof window === 'undefined') return
  consentGranted = false
  pendingEvents.length = 0
  try {
    window.oaiq?.('consent', false)
  } catch (error) {
    debugWarn('consent denial failed', error)
  }
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

function debugWarn(message: string, ...rest: unknown[]): void {
  if (!isOpenAiPixelDebugEnabled()) return
  console.warn(`[OpenAiPixel] ${message}`, ...rest)
}

function dispatch(
  name: OpenAiEventName,
  data: OpenAiEventData,
  options?: OpenAiMeasureOptions
): boolean {
  const oaiq = window.oaiq
  if (typeof oaiq !== 'function') {
    debugWarn(`window.oaiq missing; ${name} not sent`)
    return false
  }

  try {
    // The 4th argument is omitted entirely when there is nothing to put in it —
    // `measure` treats options as optional for standard events, and sending
    // `{}` would be a needless difference from the documented call shape.
    if (options && Object.keys(options).length > 0) {
      oaiq('measure', name, data, options)
    } else {
      oaiq('measure', name, data)
    }
    if (isOpenAiPixelDebugEnabled()) {
      console.info(`[OpenAiPixel] ${name}`, data, options ?? {})
    }
    return true
  } catch (error) {
    debugWarn(`${name} threw`, error)
    return false
  }
}

/**
 * Measure one event.
 *
 * Returns true only when the event was actually handed to the SDK. Callers that
 * keep a "already reported" guard MUST key it on this return value, so an event
 * that consent is holding back is not recorded as done.
 */
export function measureOpenAiEvent(
  name: OpenAiEventName,
  data: OpenAiEventData,
  options?: OpenAiMeasureOptions
): boolean {
  if (typeof window === 'undefined') return false

  try {
    if (!consentGranted) {
      if (pendingEvents.length < MAX_PENDING_EVENTS) {
        pendingEvents.push({ name, data, options })
        debugWarn(`${name} held pending consent`)
      } else {
        debugWarn(`${name} dropped; pending buffer full`)
      }
      return false
    }

    return dispatch(name, data, options)
  } catch (error) {
    // Analytics must never interrupt shopping.
    debugWarn(`${name} failed`, error)
    return false
  }
}

// ── Commerce payloads ────────────────────────────────────────────────────────

/**
 * A line item as the rest of the app already describes one. `price` is the unit
 * price in shekels (what GA4 reports); `catalogId` is the feed id and wins over
 * `id` when present, because `id` on the GA4 side is whatever that surface's
 * historical `item_id` happened to be.
 */
export interface OpenAiLineItemInput {
  id?: string
  catalogId?: string
  name?: string
  /** Unit price in shekels. */
  price?: number | string
  quantity?: number
  currency?: string
}

export const OPENAI_DEFAULT_CURRENCY = 'ILS'

export function buildOpenAiContents(
  items: OpenAiLineItemInput[],
  currency: string = OPENAI_DEFAULT_CURRENCY
): OpenAiContent[] {
  return (items || []).map(item => {
    const content: OpenAiContent = {
      content_type: 'product',
    }

    const id = item.catalogId || item.id
    if (id) content.id = id
    if (item.name) content.name = item.name

    const quantity = toPositiveInteger(item.quantity) ?? 1
    content.quantity = quantity

    // Per-unit, never the line total — the event-level `amount` is what carries
    // the whole action's value.
    const unitAmount = toMinorUnits(item.price)
    if (unitAmount !== undefined) {
      content.amount = unitAmount
      content.currency = item.currency || currency
    }

    return content
  })
}

/** Sum of unit price × quantity, in shekels. */
function sumLineItems(items: OpenAiLineItemInput[]): number {
  return (items || []).reduce((total, item) => {
    const unit = typeof item.price === 'string' ? Number.parseFloat(item.price) : item.price
    const quantity = toPositiveInteger(item.quantity) ?? 1
    return total + (Number.isFinite(unit) ? (unit as number) : 0) * quantity
  }, 0)
}

// ── Events ───────────────────────────────────────────────────────────────────

/**
 * `page_viewed`, for the initial document and every client-side navigation.
 *
 * Carries the route as a `content_type: "page"` entry rather than any kind of
 * value: a page view is not a monetary action, and per the supported-events
 * reference `currency` is only required when `amount` is present.
 */
export function trackOpenAiPageViewed(path: string, title?: string): boolean {
  const content: OpenAiContent = { id: path, content_type: 'page' }
  if (title) content.name = title

  return measureOpenAiEvent('page_viewed', {
    type: 'contents',
    contents: [content],
  })
}

/**
 * `items_added`, after the cart has actually accepted the line.
 *
 * `items` is the NEWLY ADDED line(s) only — never the whole cart — so the
 * event-level amount is the value of this one add. Repeat additions of the same
 * product are legitimately separate events and carry no `event_id`, so none of
 * them is collapsed into an earlier one.
 */
export function trackOpenAiItemsAdded(
  items: OpenAiLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!items || items.length === 0) return false

  const currency = options.currency || OPENAI_DEFAULT_CURRENCY
  const amount = toMinorUnits(options.value ?? sumLineItems(items))

  const data: OpenAiContentsEvent = {
    type: 'contents',
    contents: buildOpenAiContents(items, currency),
  }
  if (amount !== undefined) {
    data.amount = amount
    data.currency = currency
  }

  return measureOpenAiEvent('items_added', data)
}

/**
 * `checkout_started`, once per checkout attempt.
 *
 * `value` should be the authoritative order total for the attempt
 * (`useCartPricing.finalTotal`: subtotal − coupon/BOGO discount − redeemed
 * points + delivery fee), not the sum of the lines, so the event matches what
 * the shopper is about to be asked to pay.
 */
export function trackOpenAiCheckoutStarted(
  items: OpenAiLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!items || items.length === 0) return false

  const currency = options.currency || OPENAI_DEFAULT_CURRENCY
  const amount = toMinorUnits(options.value ?? sumLineItems(items))

  const data: OpenAiContentsEvent = {
    type: 'contents',
    contents: buildOpenAiContents(items, currency),
  }
  if (amount !== undefined) {
    data.amount = amount
    data.currency = currency
  }

  return measureOpenAiEvent('checkout_started', data)
}

/**
 * Deterministic `event_id` for one order's `order_created`.
 *
 * The order number verbatim, with no prefix — deliberately the same convention
 * and the same value as `buildPurchaseEventId` uses for Meta. If an OpenAI
 * server-side (Conversions API) integration is added later it must send this
 * exact value, because OpenAI dedupes on
 * (pixel id, event name, event_id) and keeps the first arrival.
 */
export function buildOpenAiOrderEventId(orderNumber: string): string {
  return orderNumber
}

/**
 * `order_created`, for an order the backend has confirmed as paid.
 *
 * `value` must be the final confirmed order total from the order record
 * (`Order.total`), never a URL parameter and never a client-side sum.
 *
 * **How shipping and tax reach this number.** `Order.total` is
 * `subtotal − discountTotal − redeemed points + deliveryFee`, written by
 * `/api/payments/create-low-profile` from server-validated prices and charged
 * verbatim by Cardcom.
 *
 *  - *Discounts* (coupons, the automatic BOGO deal, redeemed loyalty points at
 *    1 point = ₪1) are already subtracted. The per-unit `contents[].amount`
 *    values are `OrderItem.price`, which is likewise the price actually
 *    charged for that line.
 *  - *Shipping* is `Order.deliveryFee` — ₪30 below the ₪300 free-delivery
 *    threshold, ₪0 above it and ₪0 for self-pickup. It is inside the event
 *    amount and has no `contents[]` entry of its own, which is exactly why the
 *    event-level amount is NOT the sum of the lines.
 *  - *Tax* adds nothing, because there is no tax line to add. Israeli retail
 *    prices are quoted VAT-inclusive, so the schema has no `Order.tax` column
 *    and the VAT is already inside every per-unit price. (GA4's `trackPurchase`
 *    accepts a `tax` option; nothing on this site ever passes one.)
 */
export function trackOpenAiOrderCreated(
  orderNumber: string,
  items: OpenAiLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!orderNumber) return false

  const currency = options.currency || OPENAI_DEFAULT_CURRENCY
  const amount = toMinorUnits(options.value ?? sumLineItems(items))

  const data: OpenAiContentsEvent = {
    type: 'contents',
    contents: buildOpenAiContents(items, currency),
  }
  if (amount !== undefined) {
    data.amount = amount
    data.currency = currency
  }

  return measureOpenAiEvent('order_created', data, {
    event_id: buildOpenAiOrderEventId(orderNumber),
  })
}

/**
 * `registration_completed`, for a genuinely new customer account.
 *
 * `customer_action`, with no amount: the club carries no joining fee, and
 * `currency` is only legal alongside an `amount`. No customer field of any kind
 * is attached — the supported Pixel surface for identifiers is the hashed
 * `user` object on `init`, and nothing here sends raw contact details.
 */
export function trackOpenAiRegistrationCompleted(): boolean {
  return measureOpenAiEvent('registration_completed', { type: 'customer_action' })
}

/** Re-exported so call sites need one import to build a payload. */
export { buildCatalogFeedId }
