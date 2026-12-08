import {
  TIKTOK_PIXEL_ID,
  TIKTOK_PIXEL_SDK_URL,
  isTikTokPixelDebugEnabled,
  isTikTokPixelConsentRequired,
} from '@/lib/tiktok-pixel-config'

/**
 * The TikTok Pixel base code, inline in <head>.
 *
 * This is TikTok's own published snippet, with three deliberate differences
 * from the copy-paste version in Events Manager:
 *
 *  1. the pixel id and the SDK URL come from `lib/tiktok-pixel-config.ts`
 *     rather than being hardcoded twice;
 *  2. `ttq.debug(true)` is emitted in development;
 *  3. `ttq.holdConsent()` is emitted before `ttq.load()` when the Pixel is put
 *     on the deferred tier — see `isTikTokPixelConsentRequired`. On the shipping
 *     tier nothing is emitted, which is the SDK's own default and means events
 *     report immediately.
 *
 * A server-rendered inline <script> rather than next/script or a `useEffect`,
 * for the same reasons as `OpenAiPixelScript`: `window.ttq` has to exist before
 * anything can measure, the SDK download should start as early as possible, and
 * `ttq.page()` below has to run against the URL the shopper actually landed on
 * rather than one a client-side navigation has already rewritten.
 *
 * Rendered exactly once per document: this sits in `RootShell`'s <head>, and
 * RootShell is rendered by whichever of the two root layouts owns the route
 * (`app/(site)/[lng]/layout.tsx` for the storefront,
 * `app/(unlocalized)/layout.tsx` for the payment callbacks, admin, preview and
 * review). The snippet's own `w[t]=w[t]||[]` and `ttq._i[e]` guards make a
 * second copy harmless, but there is no second copy.
 *
 * ## Why there is no page-view effect anywhere
 *
 * `ttq.page()` is called once, here, and never again — unlike the OpenAI
 * Pixel, which needs `OpenAiPixelClient` to report every client-side
 * navigation. This pixel's server-side configuration enables the SDK's
 * `HistoryObserver` plugin with `dynamic_web_pageview: true`, which patches
 * `history.pushState` / `replaceState` and fires a Pageview itself whenever the
 * URL changes. Adding a manual `ttq.page()` on route change would double-count
 * every navigation on the site.
 *
 * Note for the day this site grows a Content-Security-Policy (it has none
 * today): an inline snippet needs the response nonce or its hash on
 * `script-src`. See TIKTOK_PIXEL_CSP_SOURCES in lib/tiktok-pixel-config.ts.
 */
export default function TikTokPixelScript() {
  const hold = isTikTokPixelConsentRequired() ? '\n  ttq.holdConsent();' : ''
  const debug = isTikTokPixelDebugEnabled() ? '\n  ttq.debug(true);' : ''

  const snippet = `
!function (w, d, t) {
  w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(
var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var r=${JSON.stringify(
    TIKTOK_PIXEL_SDK_URL
  )},o=n&&n.partner;ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=r,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};n=document.createElement("script")
;n.type="text/javascript",n.async=!0,n.src=r+"?sdkid="+e+"&lib="+t;e=document.getElementsByTagName("script")[0];e.parentNode.insertBefore(n,e)};
${hold}${debug}
  ttq.load(${JSON.stringify(TIKTOK_PIXEL_ID)});
  ttq.page();
}(window, document, 'ttq');
`.trim()

  return <script id="tiktok-pixel" dangerouslySetInnerHTML={{ __html: snippet }} />
}
