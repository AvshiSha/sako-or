/**
 * OpenAI Measurement Pixel configuration, shared by the server component that
 * writes the <head> snippet and the client helper that calls into it.
 *
 * Kept out of `lib/openaiPixel.ts` on purpose: that module is `'use client'`,
 * and a server component cannot call a function exported from a client module.
 * The <head> snippet has to be server-rendered to load the SDK as early as
 * possible, so the two values it needs live here instead.
 */

/**
 * Pixel id. Env-overridable so a staging deployment can point at a test pixel,
 * with the production id as the fallback — the same shape as GA4's measurement
 * id in `lib/dataLayer.ts`.
 */
export const OPENAI_PIXEL_ID =
  process.env.NEXT_PUBLIC_OPENAI_PIXEL_ID || 'XniXfAfXreRRWNBdVFmy6y'

export const OPENAI_PIXEL_SDK_URL = 'https://bzrcdn.openai.com/sdk/oaiq.min.js'

/**
 * The hostnames the Pixel needs, for whenever this site grows a
 * Content-Security-Policy. There is none today — no `headers()` in
 * next.config.ts, no CSP in vercel.json, no middleware header — so nothing
 * needed changing to install the Pixel. Recorded here so that whoever adds one
 * does not have to go back to the docs:
 *
 *   script-src   https://bzrcdn.openai.com   (the SDK)
 *   connect-src  https://bzr.openai.com      (fetch / sendBeacon event pings)
 *   connect-src  https://bzrcdn.openai.com   (per-pixel configuration)
 *   img-src      https://bzr.openai.com      (image-request fallback)
 *
 * The snippet is inline, so it would also need the response's nonce or hash on
 * `script-src` (and on `script-src-elem`, if that directive is set).
 */
export const OPENAI_PIXEL_CSP_SOURCES = {
  scriptSrc: ['https://bzrcdn.openai.com'],
  connectSrc: ['https://bzr.openai.com', 'https://bzrcdn.openai.com'],
  imgSrc: ['https://bzr.openai.com'],
} as const

/**
 * `debug: true` logs every SDK action to the console. On in development, and in
 * production only when NEXT_PUBLIC_OPENAI_PIXEL_DEBUG is explicitly set, so a
 * verification pass against a production build can be turned on without a code
 * change. Debug logging does not suppress the events themselves.
 */
export function isOpenAiPixelDebugEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_OPENAI_PIXEL_DEBUG === 'true') return true
  if (process.env.NEXT_PUBLIC_OPENAI_PIXEL_DEBUG === 'false') return false
  return process.env.NODE_ENV !== 'production'
}

/**
 * Which of the site's two existing measurement tiers the Pixel joins.
 *
 * SAKO-OR has two:
 *
 *   - Google Tag Manager waits for the cookie notice to be acknowledged
 *     (`DeferredAnalytics` + `hasCookieNoticeBeenSeen`).
 *   - The Meta Pixel does not wait at all — `lib/facebookPixel.ts` says so in
 *     as many words: "no consent required in Israel, just inform users".
 *
 * **The Pixel is on the Meta tier**, decided by the site owner on 2026-12-07:
 * the two ad pixels behave identically, the cookie notice informs rather than
 * gates, and `oaiq("consent", true)` is set in the <head> snippet before
 * `init`.
 *
 * Two reasons it matters beyond consistency. The SDK captures the `oppref`
 * parameter from the URL of the page it first runs on; granting at init is the
 * only way to be certain it is captured, because the docs do not say whether a
 * later `consent(true)` re-reads the URL. And the Pixel then writes `__oppref`
 * (30 days) and `__obref` (365 days) from the first page view rather than from
 * whenever the notice happens to be dismissed.
 *
 * It is the code default rather than an env var because `.env` and `.env.local`
 * are both gitignored: a deployment that relied on the variable being present
 * would silently fall back to the other tier.
 *
 * Set NEXT_PUBLIC_OPENAI_PIXEL_REQUIRE_CONSENT=true to put the Pixel back on the
 * GTM tier — `oaiq("consent", false)` at init, granted by `OpenAiPixelClient`
 * once the notice has been seen, with events held in `lib/openaiPixel.ts`'s
 * pending buffer until then rather than dropped. That path is covered by
 * `lib/openaiPixel.test.ts`. Anything other than the exact string `"true"`,
 * including `"false"` and an unset variable, keeps the Meta tier.
 */
export function isOpenAiPixelConsentRequired(): boolean {
  return process.env.NEXT_PUBLIC_OPENAI_PIXEL_REQUIRE_CONSENT === 'true'
}
