'use client'

/**
 * The browser-side signals a TikTok *server* event needs, captured in the
 * browser because the server cannot see them.
 *
 * ## Why this file exists at all
 *
 * The server-side `Purchase` fires from the Cardcom webhook
 * (`app/api/webhook/cardcom/route.ts`), which is a server-to-server call made
 * by Cardcom — not by the shopper. So at that moment there is:
 *
 *   - no `_ttp` cookie (it is on the shopper's browser, not in Cardcom's request)
 *   - no `ttclid` (it was a parameter on the landing URL, days earlier perhaps)
 *   - no usable `ip` or `user_agent` — `request.headers` there describes
 *     *Cardcom's* server. Sending those would be worse than sending nothing:
 *     every order would look like it came from one machine in Cardcom's data
 *     centre.
 *
 * TikTok's matching leans heavily on `ttclid` (the click that led here) and
 * `ttp` (the pixel's own first-party cookie), so losing them costs most of the
 * attribution the server event exists to provide. They are therefore collected
 * here, handed to `/api/payments/create-low-profile` — a request that *is* made
 * by the shopper's browser — and frozen onto the order's `paymentData` for the
 * webhook to read back.
 *
 * ## Why ttclid is persisted rather than read from the URL at checkout
 *
 * `?ttclid=…` arrives on the landing URL and is gone by the time anyone reaches
 * checkout, which may be several navigations or several days later. It is
 * copied into a first-party cookie on first sight, the same approach
 * `lib/metaExternalId.ts` takes for the guest id. 30 days, to cover TikTok's
 * 28-day click-through attribution window.
 *
 * The TikTok SDK also stashes the click id itself (its config names a
 * `ttoclid` storage key), but that is private SDK state with no documented
 * accessor, so it is not read here.
 */

import Cookies from 'js-cookie'

import { resolveMetaExternalId } from '@/lib/metaExternalId'

/** The query parameter TikTok appends to an ad's landing URL. */
export const TIKTOK_CLICK_ID_PARAM = 'ttclid'

/** Our own copy of it. Not `_ttclid`, to avoid colliding with TikTok's own keys. */
const TIKTOK_CLICK_ID_COOKIE = 'sako_ttclid'

/** The TikTok Pixel's first-party cookie, which the SDK sets and owns. */
const TIKTOK_TTP_COOKIE = '_ttp'

const CLICK_ID_EXPIRY_DAYS = 30

const cookieOptions: Cookies.CookieAttributes = {
  expires: CLICK_ID_EXPIRY_DAYS,
  path: '/',
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
}

/**
 * What the browser hands the server, and what the server freezes onto the order.
 *
 * Deliberately only identifiers and context — no prices, no item list. Those
 * come from the order record at webhook time, which is the one authoritative
 * source for what was actually charged.
 */
export interface TikTokAttribution {
  /** TikTok click id from the ad landing URL. */
  ttclid?: string
  /** The pixel's `_ttp` first-party cookie value. */
  ttp?: string
  /**
   * The same stable person id the browser pixel reports — Firebase uid when
   * signed in, else the persisted guest id. Sent raw; the server lower-cases
   * and hashes it, matching what `buildTikTokIdentifyPayload` sends.
   */
  externalId?: string
  /** The page the shopper paid from, for the event's `page.url`. */
  url?: string
}

/**
 * Copy `?ttclid=…` off the current URL into our cookie, if it is there.
 *
 * Idempotent, and refreshes the expiry on a repeat click so an active
 * advertising relationship does not lapse mid-window. A later visit with no
 * parameter leaves the stored value alone — that is the whole point of storing
 * it. A *new* click overwrites it, because the most recent click is the one
 * TikTok attributes to.
 */
export function captureTikTokClickId(): string | undefined {
  if (typeof window === 'undefined') return undefined

  try {
    const fromUrl = new URLSearchParams(window.location.search).get(TIKTOK_CLICK_ID_PARAM)

    if (fromUrl?.trim()) {
      const clickId = fromUrl.trim()
      Cookies.set(TIKTOK_CLICK_ID_COOKIE, clickId, cookieOptions)
      return clickId
    }

    return Cookies.get(TIKTOK_CLICK_ID_COOKIE)?.trim() || undefined
  } catch {
    // Cookies blocked: the server event simply goes without ttclid rather than
    // the checkout breaking.
    return undefined
  }
}

/**
 * Everything the server needs, read at the moment the payment session is
 * created.
 *
 * Never throws: an attribution failure must not stop someone paying, so every
 * field is independently optional and a total failure returns `{}`.
 */
export function readTikTokAttribution(): TikTokAttribution {
  if (typeof window === 'undefined') return {}

  const attribution: TikTokAttribution = {}

  try {
    const ttclid = captureTikTokClickId()
    if (ttclid) attribution.ttclid = ttclid
  } catch {
    /* ignore */
  }

  try {
    const ttp = Cookies.get(TIKTOK_TTP_COOKIE)?.trim()
    if (ttp) attribution.ttp = ttp
  } catch {
    /* ignore */
  }

  try {
    const externalId = resolveMetaExternalId()
    if (externalId) attribution.externalId = externalId
  } catch {
    /* ignore */
  }

  try {
    attribution.url = window.location.href
  } catch {
    /* ignore */
  }

  return attribution
}
