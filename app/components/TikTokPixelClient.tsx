'use client'

import { useEffect } from 'react'

import { hasCookieNoticeBeenSeen } from '@/lib/cookies'
import { COOKIE_NOTICE_SEEN_EVENT } from '@/app/components/DeferredAnalytics'
import { grantTikTokPixelConsent } from '@/lib/tiktokPixel'
import { captureTikTokClickId } from '@/lib/tiktok-attribution'
import { isTikTokPixelConsentRequired } from '@/lib/tiktok-pixel-config'

/**
 * Measurement consent for the TikTok Pixel.
 *
 * On the shipping tier this does nothing at all, and that is the intended
 * state: the <head> snippet never calls `ttq.holdConsent()`, so the SDK's
 * consent mode stays permissive and events report as they are sent — the same
 * tier the Meta and OpenAI pixels are on.
 *
 * On the deferred tier (NEXT_PUBLIC_TIKTOK_PIXEL_REQUIRE_CONSENT=true) the
 * snippet holds consent and this grants it once the cookie notice has been
 * acknowledged, using the same event `DeferredAnalytics` listens for so the two
 * turn on at the same moment. Nothing measured before then is lost: in HOLD
 * mode the SDK queues each event into the `tt_hold_events` localStorage key and
 * flushes the queue on grant. That is why this component is so much smaller
 * than `OpenAiPixelClient` — there is no pending buffer to maintain, and no
 * per-navigation page view to report either, because this pixel's
 * `HistoryObserver` plugin fires Pageview on client-side navigations itself.
 */
export default function TikTokPixelClient() {
  /**
   * Copy `?ttclid=…` off the landing URL into a first-party cookie.
   *
   * The server-side `Purchase` needs it and cannot get it any other way: by
   * the time the Cardcom webhook fires, the parameter is long gone and the
   * request is not even the shopper's. See `lib/tiktok-attribution.ts`.
   *
   * An effect rather than part of the <head> snippet is safe here, unlike the
   * OpenAI Pixel's `oppref`: that one is read by the SDK itself before
   * hydration, whereas this is read by our own code, and App Router does not
   * rewrite the URL before the first effect runs. Runs once — a client-side
   * navigation cannot introduce a ttclid that was not in the landing URL.
   */
  useEffect(() => {
    captureTikTokClickId()
  }, [])

  useEffect(() => {
    if (!isTikTokPixelConsentRequired()) return

    if (hasCookieNoticeBeenSeen()) {
      grantTikTokPixelConsent()
      return
    }

    const onNoticeSeen = () => grantTikTokPixelConsent()
    window.addEventListener(COOKIE_NOTICE_SEEN_EVENT, onNoticeSeen)
    return () => window.removeEventListener(COOKIE_NOTICE_SEEN_EVENT, onNoticeSeen)
  }, [])

  return null
}
