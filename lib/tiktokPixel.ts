'use client'

/**
 * TikTok Pixel (`ttq`).
 *
 * The SDK stub itself is installed server-side, inline in <head>, by
 * `app/components/TikTokPixelScript.tsx` — see that file for why it is not
 * loaded from here, and for why nothing in this module ever calls `ttq.page()`.
 * This module is the only thing that ever *calls* the pixel, and it exists so
 * that:
 *
 *   - no call site has to know the stub's command queue exists, or that the
 *     real bundle may still be downloading (the stub buffers for us);
 *   - no call site can throw into a shopper's click handler. Every public
 *     function here is wrapped and returns a boolean rather than raising;
 *   - the payload shape lives in one place, so a `contents[]` entry cannot be
 *     built with Meta's field names (`id`, `item_price`) by accident — TikTok
 *     uses `content_id` and `price`, and silently accepts and ignores anything
 *     else;
 *   - amounts cross the boundary exactly once, through `roundMoney`.
 *
 * ## Field names and semantics, verified against the live SDK bundle
 *
 * Both of TikTok's documentation hosts (`business-api.tiktok.com/portal/docs`
 * and `ads.tiktok.com/gateway/docs`) serve a JavaScript shell that cannot be
 * read without a browser, and the third-party guides contradict each other on
 * the purchase event's name. So the following was read out of the pixel's own
 * bundle (`analytics.tiktok.com/i18n/pixel/static/main.<hash>.js`) on
 * 2026-12-08:
 *
 *  - The canonical event names are the keys of the SDK's internal event map,
 *    and `Purchase` carries `CompletePayment` as an alias — both resolve to the
 *    same internal event (`shopping`), and the SDK's own
 *    `isPurchase = t => t === 'CompletePayment' || t === 'Purchase'` treats the
 *    two identically. **`Purchase` is the name used below**, deliberately: it is
 *    the canonical key, and it is the name the Events API reports the same
 *    conversion under (`lib/tiktok-events-api.ts`). TikTok dedupes on
 *    (pixel, event name, event_id), and it is not documented whether the name
 *    is compared before or after alias resolution — so the browser and the
 *    server send the identical literal string rather than betting on it.
 *  - `PlaceAnOrder` (alias `Checkout`) is a *different* event — order placed,
 *    not payment completed. This site has no such step: the Cardcom redirect is
 *    the payment, so only `Purchase` is sent.
 *  - For `Purchase`, `CompletePayment`, `InitiateCheckout`, `AddToCart`,
 *    `PlaceAnOrder`, `ViewContent` and `AddToWishlist` the SDK warns unless the
 *    payload carries either `content_id` or a `contents` array in which *every*
 *    entry has a `content_id`. That is why `buildTikTokContents` drops entries
 *    without an id rather than sending them.
 *  - `content_type` must be one of `product`, `product_group`, `destination`,
 *    `hotel`, `flight`, `vehicle`.
 *  - `event_id` is read from the third argument (`event_id` or `eventID`).
 *
 * Docs (require a browser):
 *   https://business-api.tiktok.com/portal/docs?id=1739585696931842
 *   https://ads.tiktok.com/help/article/standard-events-parameters
 */

import { buildCatalogFeedId } from '@/lib/catalog-feed-id'
import { normalizeIsraelPhoneInput } from '@/lib/phone'
import { resolveMetaExternalId } from '@/lib/metaExternalId'
import {
  TIKTOK_PIXEL_ID,
  TIKTOK_PIXEL_NAME,
  TIKTOK_PIXEL_SDK_URL,
  isTikTokPixelDebugEnabled,
  isTikTokPixelConsentRequired,
} from '@/lib/tiktok-pixel-config'

export {
  TIKTOK_PIXEL_ID,
  TIKTOK_PIXEL_NAME,
  TIKTOK_PIXEL_SDK_URL,
  isTikTokPixelDebugEnabled,
  isTikTokPixelConsentRequired,
}

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * The standard web events this site sends. The SDK supports more (`Search`,
 * `AddToWishlist`, `Subscribe`, `Contact`, `Download`, `Lead`, `ClickButton`,
 * `StartTrial`, `SubmitForm`, `FindLocation`, `Schedule`, `CustomizeProduct`,
 * `PlaceAnOrder`, `SubmitApplication`…); only the ones with a real trigger on
 * the storefront are modelled, so an event name cannot be sent that no funnel
 * step produces.
 *
 * `Pageview` is deliberately absent: it is fired by the base code once and by
 * the SDK's own HistoryObserver on every client-side navigation thereafter.
 */
export type TikTokEventName =
  | 'ViewContent'
  | 'AddToCart'
  | 'InitiateCheckout'
  | 'AddPaymentInfo'
  | 'Purchase'
  | 'CompleteRegistration'

/** The only `content_type` this catalogue uses. */
export const TIKTOK_CONTENT_TYPE = 'product' as const

/** One entry of `contents[]`. */
export interface TikTokContent {
  /** Required by the SDK's validation. Catalogue feed id — see lib/catalog-feed-id.ts. */
  content_id: string
  content_type: typeof TIKTOK_CONTENT_TYPE
  content_name?: string
  content_category?: string
  /** Integer. */
  quantity?: number
  /** PER UNIT, in major units (shekels) — never the line total. */
  price?: number
}

export interface TikTokEventProperties {
  contents?: TikTokContent[]
  content_type?: typeof TIKTOK_CONTENT_TYPE
  /** Value of the whole action, in major units (shekels). */
  value?: number
  currency?: string
  /** Order number, on Purchase. */
  order_id?: string
  description?: string
  query?: string
  status?: string
}

export interface TikTokTrackOptions {
  /**
   * Deduplication key, matched against the same event reported through the
   * TikTok Events API. Must be deterministic for a given real-world action —
   * not random per call — or a repeat report counts twice.
   */
  event_id?: string
}

/** The identifiers TikTok's Advanced Matching accepts on `ttq.identify()`. */
export interface TikTokIdentifyInput {
  email?: string | null
  phone?: string | null
  /** Stable advertiser-side person id — Firebase uid, or the persisted guest id. */
  externalId?: string | null
  firstName?: string | null
  lastName?: string | null
  city?: string | null
  state?: string | null
  zip?: string | null
  country?: string | null
}

/** The payload as `ttq.identify()` receives it, in TikTok's own field names. */
interface TikTokIdentifyPayload {
  email?: string
  phone_number?: string
  external_id?: string
  first_name?: string
  last_name?: string
  city?: string
  state?: string
  zip_code?: string
  country?: string
}

type TtqFn = {
  (command: string, ...args: unknown[]): void
  page: (...args: unknown[]) => void
  track: (event: string, properties?: unknown, options?: unknown) => void
  identify: (payload: unknown) => void
  instance: (pixelId: string) => unknown
  instances?: (...args: unknown[]) => void
  debug: (enabled?: boolean) => void
  holdConsent: () => void
  revokeConsent: () => void
  grantConsent: () => void
  methods?: string[]
  _i?: Record<string, unknown>
}

declare global {
  interface Window {
    ttq?: TtqFn
    TiktokAnalyticsObject?: string
  }
}

// ── Money ────────────────────────────────────────────────────────────────────

/**
 * Shekels, rounded to the agora. ₪449.90 stays 449.9.
 *
 * TikTok takes amounts in the currency's MAJOR unit, unlike the OpenAI Pixel,
 * which wants integer minor units — so there is no ×100 here, and
 * `lib/openaiPixel.ts`'s `toMinorUnits` must not be reused for this payload.
 *
 * Rounding is still needed, because the authoritative figures upstream are
 * floats produced by discount arithmetic (`useCartPricing`), where a total of
 * 449.9 can arrive as 449.89999999999998.
 *
 * Returns undefined for anything that is not a usable amount, so a broken
 * number becomes an omitted field rather than `value: NaN`, which the SDK would
 * flag as an invalid parameter and which costs the event its reported value.
 * Negative values are also dropped: nothing in the supported taxonomy has one.
 */
export function roundMoney(amount: number | string | null | undefined): number | undefined {
  if (amount === null || amount === undefined) return undefined

  const numeric =
    typeof amount === 'string' ? Number.parseFloat(amount.replace(/[^\d.-]/g, '')) : amount

  if (!Number.isFinite(numeric) || numeric < 0) return undefined

  return Math.round(numeric * 100) / 100
}

function toPositiveInteger(value: number | string | null | undefined): number | undefined {
  const numeric = typeof value === 'string' ? Number.parseInt(value, 10) : value
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return undefined
  const rounded = Math.round(numeric)
  return rounded > 0 ? rounded : undefined
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

function debugWarn(message: string, ...rest: unknown[]): void {
  if (!isTikTokPixelDebugEnabled()) return
  console.warn(`[TikTokPixel] ${message}`, ...rest)
}

function getTtq(): TtqFn | undefined {
  if (typeof window === 'undefined') return undefined
  // The base code installs `window.ttq` as an array decorated with the command
  // methods, so `typeof ttq !== 'function'` — check for the method we are about
  // to call instead.
  const ttq = window.ttq
  return ttq && typeof ttq.track === 'function' ? ttq : undefined
}

/**
 * Send one event.
 *
 * Returns true only when the event was actually handed to the SDK. Callers that
 * keep an "already reported" guard should key it on this return value.
 *
 * A `true` here does not mean the event has left the browser: on the deferred
 * tier the SDK holds it in its own persistent queue and flushes it on
 * `grantConsent()`. That is safe for the guards precisely *because* the queue
 * is persisted and replayed — nothing is dropped between the two, so an event
 * recorded as reported really will be reported.
 */
export function ttqTrack(
  name: TikTokEventName,
  properties: TikTokEventProperties = {},
  options?: TikTokTrackOptions
): boolean {
  const ttq = getTtq()
  if (!ttq) {
    debugWarn(`window.ttq missing; ${name} not sent`)
    return false
  }

  try {
    // The 3rd argument is omitted entirely when there is nothing to put in it,
    // rather than sent as `{}`, to keep to the documented call shape.
    if (options?.event_id) {
      ttq.track(name, properties, { event_id: options.event_id })
    } else {
      ttq.track(name, properties)
    }

    if (isTikTokPixelDebugEnabled()) {
      console.info(`[TikTokPixel] ${name}`, properties, options ?? {})
    }
    return true
  } catch (error) {
    // Analytics must never interrupt shopping.
    debugWarn(`${name} threw`, error)
    return false
  }
}

// ── Consent ──────────────────────────────────────────────────────────────────

/**
 * Tell the SDK the cookie notice has been acknowledged.
 *
 * A no-op on the shipping tier, where `holdConsent()` was never called and the
 * consent mode is already permissive — calling `grantConsent()` there would
 * also be harmless, but saying so in code is clearer than relying on it.
 */
export function grantTikTokPixelConsent(): boolean {
  const ttq = getTtq()
  if (!ttq || !isTikTokPixelConsentRequired()) return false

  try {
    ttq.grantConsent()
    return true
  } catch (error) {
    debugWarn('consent grant failed', error)
    return false
  }
}

/**
 * Stop reporting and discard anything the SDK is holding.
 *
 * Not wired to any UI today: the cookie notice informs rather than gates, and
 * has no "reject" control to hang this off. It exists so that adding one does
 * not require reaching for `window.ttq` directly.
 */
export function revokeTikTokPixelConsent(): boolean {
  const ttq = getTtq()
  if (!ttq) return false

  try {
    ttq.revokeConsent()
    return true
  } catch (error) {
    debugWarn('consent revoke failed', error)
    return false
  }
}

// ── Advanced Matching ────────────────────────────────────────────────────────

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase()
}

function hasValue(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Build the `ttq.identify()` payload.
 *
 * **Values are passed in plain, not hashed, and that is correct.** The SDK
 * hashes them itself: its identify handler is
 * `email = isHash(v) ? v : sha256(lowercase(v))` and
 * `phone_number = isHash(v) ? v : sha256(normalizePhone(v))`, so a plain value
 * is normalised and SHA-256'd in the browser before it is sent, and a value
 * that already looks like a hash is passed through untouched. Hashing here as
 * well would double-hash and destroy the match. (Verified in the SDK bundle;
 * several third-party wrappers get this wrong and hash client-side.)
 *
 * The phone number is still normalised to E.164 here, because the SDK parses it
 * with libphonenumber and *no default region* — an Israeli local number like
 * `0504487979` does not parse without its country code, so `+972504487979` is
 * what has to arrive. Note this differs from Meta, which wants the same number
 * with the leading `+` stripped (`lib/facebookPixel.ts`).
 *
 * `normalizeIsraelPhoneInput`, the lenient entry point, rather than the strict
 * `normalizeIsraelE164`: most of these numbers were typed into the checkout
 * form, and the strict function rejects two shapes a customer in Israel
 * reasonably writes — the bare national number (`501234567`) and the `00972`
 * prefix. Those would otherwise reach TikTok with no phone identifier at all
 * while the order itself went through, which is the worst of both outcomes.
 *
 * Email is lower-cased and trimmed here too: the SDK only lower-cases, so a
 * trailing space would otherwise change the hash.
 */
export function buildTikTokIdentifyPayload(
  input: TikTokIdentifyInput
): TikTokIdentifyPayload | undefined {
  const payload: TikTokIdentifyPayload = {}

  if (hasValue(input.email)) payload.email = normalizeEmail(input.email)

  if (hasValue(input.phone)) {
    const e164 = normalizeIsraelPhoneInput(input.phone)
    if (e164) payload.phone_number = e164
  }

  // Lower-cased, unlike the Meta pixel's external_id, which is sent raw and
  // case-preserved. The reason is the server side: TikTok's documented
  // normalisation for an `external_id` the *advertiser* hashes is
  // `sha256(lowercase(value))`, which is what `lib/tiktok-events-api.ts` sends
  // for the same person. Lower-casing here as well means the two sides present
  // the same string whether or not TikTok also lower-cases the raw browser
  // value on its side — the one choice that matches either way.
  //
  // Safe for a Firebase uid despite the case sensitivity: this value is only
  // ever an opaque matching key for TikTok, never read back or used to look an
  // account up. `resolveMetaExternalId` keeps feeding Meta the raw form.
  if (hasValue(input.externalId)) payload.external_id = input.externalId.trim().toLowerCase()

  if (hasValue(input.firstName)) payload.first_name = normalizeName(input.firstName)
  if (hasValue(input.lastName)) payload.last_name = normalizeName(input.lastName)
  if (hasValue(input.city)) payload.city = normalizeName(input.city)
  if (hasValue(input.state)) payload.state = normalizeName(input.state)
  if (hasValue(input.zip)) payload.zip_code = input.zip.trim().toLowerCase()
  if (hasValue(input.country)) payload.country = normalizeName(input.country)

  return Object.keys(payload).length > 0 ? payload : undefined
}

/**
 * Accumulated identifiers for the current person.
 *
 * `ttq.identify()` is additive on the SDK side, but this site learns the
 * identity in pieces — uid on auth, email/phone/name/address at checkout — and
 * re-sending the accumulated whole each time is what makes the *last* identify
 * before a conversion complete. Reset on logout via `resetTikTokIdentity`.
 */
let accumulated: TikTokIdentifyInput = {}

/** Identity-defining fields: a change in either means a different person. */
function identityOf(input: TikTokIdentifyInput): { email?: string; phone?: string } {
  const identity: { email?: string; phone?: string } = {}
  if (hasValue(input.email)) identity.email = normalizeEmail(input.email)
  if (hasValue(input.phone)) identity.phone = normalizeIsraelPhoneInput(input.phone) ?? undefined
  return identity
}

function conflictsWithAccumulated(incoming: { email?: string; phone?: string }): boolean {
  const current = identityOf(accumulated)
  if (!current.email && !current.phone) return false
  if (incoming.email && current.email && incoming.email !== current.email) return true
  if (incoming.phone && current.phone && incoming.phone !== current.phone) return true
  return false
}

/**
 * Send Advanced Matching identifiers for the current person.
 *
 * Merges with what was already reported for the same identity, so a partial
 * update in one flow (login → checkout → purchase) does not clear fields
 * learned earlier. A conflicting email or phone is treated as a different
 * person and drops everything accumulated first, so one visitor's details can
 * never be attached to the next one's conversion.
 *
 * Returns true only when something was actually handed to the SDK.
 */
export function identifyTikTokUser(input: TikTokIdentifyInput): boolean {
  if (typeof window === 'undefined') return false

  try {
    const incoming = identityOf(input)
    if (conflictsWithAccumulated(incoming)) accumulated = {}

    const merged: TikTokIdentifyInput = { ...accumulated }
    for (const key of Object.keys(input) as Array<keyof TikTokIdentifyInput>) {
      const value = input[key]
      if (hasValue(value)) {
        merged[key] = value
      } else if (value !== undefined) {
        // Explicit null or empty string — do not inherit a stale value.
        delete merged[key]
      }
    }

    // Fill in external_id when the caller named none, so every identify carries
    // the stable person id. This is the same value the Meta Pixel reports as
    // `external_id` (`lib/metaExternalId.ts`: the Firebase uid when signed in,
    // otherwise a persisted first-party guest id) — deliberately shared, since
    // it is one advertiser-side id for one person and keeping two in step would
    // be harder than keeping one.
    if (!hasValue(merged.externalId)) {
      const externalId = resolveMetaExternalId()
      if (externalId) merged.externalId = externalId
    }

    accumulated = merged

    const payload = buildTikTokIdentifyPayload(merged)
    if (!payload) return false

    const ttq = getTtq()
    if (!ttq || typeof ttq.identify !== 'function') {
      debugWarn('window.ttq missing; identify not sent')
      return false
    }

    ttq.identify(payload)
    if (isTikTokPixelDebugEnabled()) {
      // Field names only. The values are personal data and are not logged, even
      // in development.
      console.info('[TikTokPixel] identify', Object.keys(payload))
    }
    return true
  } catch (error) {
    debugWarn('identify failed', error)
    return false
  }
}

/**
 * Forget the accumulated identity on logout.
 *
 * Clears this module's copy only. There is no SDK command to un-identify, so
 * the hashed values already sent stay with the events they were attached to —
 * which is correct, those events really were that person's. What this prevents
 * is the *next* identify inheriting them: without it, a guest who shops after
 * someone logs out would have the previous customer's email re-sent alongside
 * their own conversion.
 */
export function resetTikTokIdentity(): void {
  accumulated = {}
}

// ── Commerce payloads ────────────────────────────────────────────────────────

/**
 * A line item as the rest of the app already describes one — the same shape
 * `lib/openaiPixel.ts` accepts, so a call site builds one array and hands the
 * same objects to both pixels.
 *
 * `price` is the unit price in shekels (what GA4 reports); `catalogId` is the
 * feed id and wins over `id` when present, because `id` on the GA4 side is
 * whatever that surface's historical `item_id` happened to be and matches no
 * catalogue row.
 */
export interface TikTokLineItemInput {
  id?: string
  catalogId?: string
  name?: string
  /** Unit price in shekels. */
  price?: number | string
  quantity?: number
}

export const TIKTOK_DEFAULT_CURRENCY = 'ILS'

/**
 * Build `contents[]`.
 *
 * Entries with no usable id are dropped rather than sent: the SDK requires a
 * `content_id` on every entry of the array and flags the whole event when one
 * is missing, so a single unidentifiable line would otherwise cost the event.
 */
export function buildTikTokContents(items: TikTokLineItemInput[]): TikTokContent[] {
  return (items || []).reduce<TikTokContent[]>((contents, item) => {
    const contentId = (item.catalogId || item.id || '').trim()
    if (!contentId) return contents

    const content: TikTokContent = {
      content_id: contentId,
      content_type: TIKTOK_CONTENT_TYPE,
    }

    if (item.name) content.content_name = item.name
    content.quantity = toPositiveInteger(item.quantity) ?? 1

    // Per-unit, never the line total — `value` is what carries the whole
    // action's worth.
    const unitPrice = roundMoney(item.price)
    if (unitPrice !== undefined) content.price = unitPrice

    contents.push(content)
    return contents
  }, [])
}

/** Sum of unit price × quantity, in shekels. */
function sumLineItems(items: TikTokLineItemInput[]): number {
  return (items || []).reduce((total, item) => {
    const unit = typeof item.price === 'string' ? Number.parseFloat(item.price) : item.price
    const quantity = toPositiveInteger(item.quantity) ?? 1
    return total + (Number.isFinite(unit) ? (unit as number) : 0) * quantity
  }, 0)
}

/**
 * The `contents` / `value` / `currency` trio every commerce event here sends.
 *
 * `value` and `currency` always travel together: the SDK warns about a missing
 * currency whenever a value is present, and an unparseable amount is omitted
 * rather than sent as NaN, so the currency has to go with it.
 */
function buildCommerceProperties(
  items: TikTokLineItemInput[],
  options: { currency?: string; value?: number } = {}
): TikTokEventProperties {
  const currency = options.currency || TIKTOK_DEFAULT_CURRENCY
  const properties: TikTokEventProperties = {
    contents: buildTikTokContents(items),
    content_type: TIKTOK_CONTENT_TYPE,
  }

  const value = roundMoney(options.value ?? sumLineItems(items))
  if (value !== undefined) {
    properties.value = value
    properties.currency = currency
  }

  return properties
}

// ── Events ───────────────────────────────────────────────────────────────────

/** `ViewContent`, for a product detail page. */
export function ttqTrackViewContent(
  item: TikTokLineItemInput,
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!item) return false

  const properties = buildCommerceProperties([item], {
    currency: options.currency,
    value: options.value ?? roundMoney(item.price),
  })
  if (!properties.contents?.length) return false

  return ttqTrack('ViewContent', properties)
}

/**
 * `AddToCart`, after the cart has actually accepted the line.
 *
 * `items` is the NEWLY ADDED line(s) only — never the whole cart — so `value`
 * is the worth of this one add. Every caller of `trackAddToCart` in
 * `lib/dataLayer.ts` passes exactly the new line(s), which is what makes that
 * true without filtering here.
 */
export function ttqTrackAddToCart(
  items: TikTokLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!items || items.length === 0) return false

  const properties = buildCommerceProperties(items, options)
  if (!properties.contents?.length) return false

  return ttqTrack('AddToCart', properties)
}

/**
 * `InitiateCheckout`, once per checkout attempt.
 *
 * `value` should be the authoritative total for the attempt
 * (`useCartPricing.finalTotal`: subtotal − coupon/BOGO discount − redeemed
 * points + delivery fee), not the sum of the lines, so the event matches what
 * the shopper is about to be asked to pay.
 */
export function ttqTrackInitiateCheckout(
  items: TikTokLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!items || items.length === 0) return false

  const properties = buildCommerceProperties(items, options)
  if (!properties.contents?.length) return false

  return ttqTrack('InitiateCheckout', properties)
}

/** `AddPaymentInfo`, when the payment gateway is about to open. */
export function ttqTrackAddPaymentInfo(
  items: TikTokLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!items || items.length === 0) return false

  const properties = buildCommerceProperties(items, options)
  if (!properties.contents?.length) return false

  return ttqTrack('AddPaymentInfo', properties)
}

/**
 * Deterministic `event_id` for one order's `Purchase`.
 *
 * The order number verbatim, with no prefix — deliberately the same convention
 * and the same value as `buildPurchaseEventId` (Meta) and
 * `buildOpenAiOrderEventId`. If a TikTok Events API (server-side) integration
 * is added later it must send this exact value, or the server report and the
 * browser pixel will count the same order twice.
 */
export function buildTikTokOrderEventId(orderNumber: string): string {
  return orderNumber
}

/**
 * `Purchase`, for an order the backend has confirmed as paid.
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
 *    1 point = ₪1) are already subtracted. The per-unit `contents[].price`
 *    values are `OrderItem.price`, which is likewise the price actually charged
 *    for that line.
 *  - *Shipping* is `Order.deliveryFee` — ₪30 below the ₪300 free-delivery
 *    threshold, ₪0 above it and ₪0 for self-pickup. It is inside `value` and
 *    has no `contents[]` entry of its own, which is exactly why `value` is NOT
 *    the sum of the lines.
 *  - *Tax* adds nothing, because there is no tax line to add. Israeli retail
 *    prices are quoted VAT-inclusive, so the schema has no `Order.tax` column
 *    and the VAT is already inside every per-unit price.
 */
export function ttqTrackPurchase(
  orderNumber: string,
  items: TikTokLineItemInput[],
  options: { currency?: string; value?: number } = {}
): boolean {
  if (!orderNumber) return false

  const properties = buildCommerceProperties(items, options)
  properties.order_id = orderNumber

  return ttqTrack('Purchase', properties, {
    event_id: buildTikTokOrderEventId(orderNumber),
  })
}

/**
 * `CompleteRegistration`, for a genuinely new customer account.
 *
 * No value: the club carries no joining fee, and the SDK warns about a missing
 * currency whenever a value is present. No customer field is attached here
 * either — identifiers belong on `ttq.identify()`, which
 * `TikTokPixelIdentity` has already sent by this point, and nothing in this
 * module ever puts raw contact details in an event payload.
 */
export function ttqTrackCompleteRegistration(): boolean {
  return ttqTrack('CompleteRegistration', {})
}

/** Re-exported so call sites need one import to build a payload. */
export { buildCatalogFeedId }
