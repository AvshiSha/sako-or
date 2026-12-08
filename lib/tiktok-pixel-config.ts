/**
 * TikTok Pixel configuration, shared by the server component that writes the
 * <head> snippet and the client helper that calls into it.
 *
 * Kept out of `lib/tiktokPixel.ts` on purpose, for the same reason
 * `lib/openai-pixel-config.ts` is kept out of `lib/openaiPixel.ts`: that module
 * is `'use client'`, and a server component cannot call a function exported
 * from a client module. The <head> snippet has to be server-rendered so the SDK
 * starts downloading before anything else on the page.
 */

/**
 * Pixel id (`DCC0RJRC77U0FGNK2I9G`, named `sako_pixel_tiktok` in Events
 * Manager). Env-overridable so a staging deployment can point at a test pixel,
 * with the production id as the fallback — the same shape as GA4's measurement
 * id in `lib/dataLayer.ts` and the OpenAI pixel id in
 * `lib/openai-pixel-config.ts`.
 */
export const TIKTOK_PIXEL_ID =
  process.env.NEXT_PUBLIC_TIKTOK_PIXEL_ID || 'DCC0RJRC77U0FGNK2I9G'

/** The name the pixel carries in TikTok Events Manager. Informational only. */
export const TIKTOK_PIXEL_NAME = 'sako_pixel_tiktok'

/**
 * The loader the official base code points at. It is a tiny per-pixel
 * bootstrap (~5KB) that reads the pixel's server-side plugin configuration and
 * then pulls the real bundle from
 * `https://analytics.tiktok.com/i18n/pixel/static/main.<hash>.js`, so both URLs
 * are on the same host and one CSP source covers them.
 */
export const TIKTOK_PIXEL_SDK_URL = 'https://analytics.tiktok.com/i18n/pixel/events.js'

/**
 * The hostnames the Pixel needs, for whenever this site grows a
 * Content-Security-Policy. There is none today — no `headers()` in
 * next.config.ts, no CSP in vercel.json, no middleware header — so nothing
 * needed changing to install the Pixel. Recorded here so whoever adds one does
 * not have to work it out again:
 *
 *   script-src   https://analytics.tiktok.com        (loader + main bundle)
 *   connect-src  https://analytics.tiktok.com        (event reporting)
 *   connect-src  https://analytics-ipv6.tiktokw.us   (IPv6 enrichment; the
 *                                                     `EnrichIpv6` plugin is
 *                                                     enabled on this pixel)
 *   img-src      https://analytics.tiktok.com        (image-request fallback)
 *
 * The snippet is inline, so it would also need the response's nonce or hash on
 * `script-src` (and on `script-src-elem`, if that directive is set).
 */
export const TIKTOK_PIXEL_CSP_SOURCES = {
  scriptSrc: ['https://analytics.tiktok.com'],
  connectSrc: ['https://analytics.tiktok.com', 'https://analytics-ipv6.tiktokw.us'],
  imgSrc: ['https://analytics.tiktok.com'],
} as const

/**
 * `ttq.debug(true)` logs every SDK action to the console. On in development,
 * and in production only when NEXT_PUBLIC_TIKTOK_PIXEL_DEBUG is explicitly set,
 * so a verification pass against a production build can be turned on without a
 * code change. Debug logging does not suppress the events themselves.
 */
export function isTikTokPixelDebugEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_TIKTOK_PIXEL_DEBUG === 'true') return true
  if (process.env.NEXT_PUBLIC_TIKTOK_PIXEL_DEBUG === 'false') return false
  return process.env.NODE_ENV !== 'production'
}

/**
 * Which of the site's two existing measurement tiers the Pixel joins.
 *
 * SAKO-OR has two:
 *
 *   - Google Tag Manager waits for the cookie notice to be acknowledged
 *     (`DeferredAnalytics` + `hasCookieNoticeBeenSeen`).
 *   - The ad pixels do not wait at all. `lib/facebookPixel.ts` says so in as
 *     many words ("no consent required in Israel - just inform users"), and the
 *     OpenAI Pixel was put on the same tier by the site owner on 2026-12-07.
 *
 * **The TikTok Pixel is on the ad-pixel tier**, which is also the SDK's own
 * default: with `ttq.holdConsent()` never called, the consent mode stays
 * `UNKNOWN` and events report immediately.
 *
 * Set NEXT_PUBLIC_TIKTOK_PIXEL_REQUIRE_CONSENT=true to put it on the GTM tier
 * instead. That emits `ttq.holdConsent()` before `ttq.load()`, and
 * `TikTokPixelClient` calls `ttq.grantConsent()` once the notice has been seen.
 * Nothing is lost in between: in HOLD mode the SDK queues each event, persists
 * the queue to the `tt_hold_events` localStorage key, and flushes it on grant.
 * That is a real difference from the OpenAI SDK, which drops blocked events and
 * is why `lib/openaiPixel.ts` has to keep a pending buffer of its own and this
 * module does not.
 *
 * It is a code default rather than a required env var because `.env` and
 * `.env.local` are both gitignored: a deployment that relied on the variable
 * being present would silently fall back to the other tier. Anything other than
 * the exact string `"true"` keeps the ad-pixel tier.
 */
export function isTikTokPixelConsentRequired(): boolean {
  return process.env.NEXT_PUBLIC_TIKTOK_PIXEL_REQUIRE_CONSENT === 'true'
}
