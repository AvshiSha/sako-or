'use client'

import { useEffect } from 'react'

import { hasCookieNoticeBeenSeen } from '@/lib/cookies'
import { COOKIE_NOTICE_SEEN_EVENT } from '@/app/components/DeferredAnalytics'
import { grantTikTokPixelConsent } from '@/lib/tiktokPixel'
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
