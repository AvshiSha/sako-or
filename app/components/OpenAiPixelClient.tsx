'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'

import { hasCookieNoticeBeenSeen } from '@/lib/cookies'
import { COOKIE_NOTICE_SEEN_EVENT } from '@/app/components/DeferredAnalytics'
import { grantOpenAiPixelConsent, trackOpenAiPageViewed } from '@/lib/openaiPixel'
import { isOpenAiPixelConsentRequired } from '@/lib/openai-pixel-config'

/**
 * Module scope, not a ref, and that is the whole point.
 *
 * A `useRef` is per-mount, so it does not survive React Strict Mode's
 * deliberate double-invocation of effects in development, nor a remount caused
 * by a parent re-keying. Module state lives as long as the document, which is
 * exactly the lifetime a "have I already reported this page view" question has.
 */
let lastTrackedPath: string | null = null
let lastTrackedAt = 0

/**
 * How close together two reports of the SAME path have to be before the second
 * is treated as a duplicate rather than a genuine second visit.
 *
 * This is why the guard is time-boxed instead of a plain "is it the same path
 * as last time" check: a shopper who goes PDP → cart → back to the same PDP has
 * genuinely viewed that page twice and the second view must count. What cannot
 * happen in 2s of real browsing is the same route being *entered* twice, so
 * anything inside the window is a rerun (Strict Mode, hydration, a remount),
 * not a navigation.
 */
const DUPLICATE_WINDOW_MS = 2000

/**
 * Surfaces that are not the storefront: the admin panel and the warehouse
 * stock screen. Excluded for the same reason `CookieConsent` excludes them —
 * they are internal tooling, not shopping — and because the cookie notice never
 * renders there, so measurement consent is never granted and the events would
 * only ever pile up in the pending buffer.
 *
 * `/preview`, `/review` and `/mcp` are left in: they are customer-facing enough
 * to be worth a page view, and they do show the notice.
 */
function isInternalSurface(pathname: string | null): boolean {
  if (!pathname) return true
  return pathname.startsWith('/admin') || pathname.startsWith('/staff')
}

/**
 * The client half of the OpenAI Measurement Pixel: measurement consent, and
 * `page_viewed` for the initial document and every subsequent client-side
 * navigation.
 *
 * The SDK stub and `init` are installed server-side in <head> by
 * `OpenAiPixelScript`; this only ever calls into them.
 */
export default function OpenAiPixelClient() {
  const pathname = usePathname()

  /**
   * Consent.
   *
   * On the shipping (Meta) tier this is immediate: the <head> snippet already
   * granted it to the SDK, and this tells `lib/openaiPixel.ts`, which keeps its
   * own flag and pending buffer and cannot see the snippet.
   *
   * On the deferred (GTM) tier it waits for the cookie notice, using the same
   * event `DeferredAnalytics` listens for, so the two would turn on at exactly
   * the same moment. Anything measured before then is held in that buffer and
   * flushed here — not dropped.
   *
   * Declared before the page-view effect below so consent is already true by
   * the time the first view is measured. Effects run in declaration order.
   */
  useEffect(() => {
    if (!isOpenAiPixelConsentRequired() || hasCookieNoticeBeenSeen()) {
      grantOpenAiPixelConsent()
      return
    }

    const onNoticeSeen = () => grantOpenAiPixelConsent()
    window.addEventListener(COOKIE_NOTICE_SEEN_EVENT, onNoticeSeen)
    return () => window.removeEventListener(COOKIE_NOTICE_SEEN_EVENT, onNoticeSeen)
  }, [])

  /**
   * `page_viewed`.
   *
   * Keyed on `usePathname()` alone, deliberately not on the query string.
   * Collection filters, sort and pagination all live in the query on this site
   * (`lib/collectionFilterUrl.ts`), so including it would report a page view
   * per filter chip — and `useSearchParams` would also force this component,
   * and therefore `RootShell`, behind a Suspense boundary.
   *
   * Hebrew and English routes both land here because the pathname carries the
   * locale prefix (`/he/...`, `/en/...`), and that prefix is sent as part of the
   * page id rather than normalised away, so the two locales stay separable in
   * Ads Manager.
   */
  useEffect(() => {
    if (!pathname || isInternalSurface(pathname)) return

    const now = Date.now()
    if (pathname === lastTrackedPath && now - lastTrackedAt < DUPLICATE_WINDOW_MS) {
      return
    }

    lastTrackedPath = pathname
    lastTrackedAt = now

    // Best-effort display name only. App Router applies route metadata around
    // the same commit as this effect, so on a client-side navigation the title
    // can still be the previous route's for a tick. The page `id` above is the
    // authoritative identifier; this is just what reads nicely in a report.
    trackOpenAiPageViewed(pathname, document.title || undefined)
  }, [pathname])

  return null
}
