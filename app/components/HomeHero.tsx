'use client'

// ListingLink, not next/link, for every href below that points at a listing route:
// prefetching those intermittently renders an empty content area instead of the
// loading skeleton. See ListingLink - do not swap this back. Enforced by eslint.
import ListingLink from '@/app/components/ListingLink'
import {
  getHomeHeroDesktopImageUrl,
  getHomeHeroMobileImageUrl,
} from '@/lib/image-urls'
import { getOptimizedRemoteImageUrl } from '@/lib/optimized-image-url'

interface HomeHeroProps {
  lng: 'en' | 'he'
}

/** Native dimensions of the December 2026 "Winter Sale - dropping now" hero
 * stills, read off the delivered files: mobile 1612x2867 and desktop 2100x900.
 * The aspect-ratio boxes below are built from exactly these numbers, so
 * object-cover crops nothing at either breakpoint.
 *
 * Zero crop is not a nicety here the way it was for the video hero this
 * replaces. The headline is baked into the artwork and runs close to the side
 * edges in both cuts: on desktop "dropping" starts at ~5% from the left and the
 * Sale ring ends at ~91%, so the md:aspect-[2/1] box the Hanukkah video used
 * (which trimmed ~7% off each side) would clip the leading "d". Mobile is 9:16
 * to within a rounding error - 0.5623 against 0.5625 - so aspect-[1612/2867]
 * and aspect-[9/16] are the same box in practice; the explicit ratio is used so
 * the next asset that is NOT 9:16 does not silently start cropping.
 *
 * The Hanukkah MP4s and their posters are still in Firebase Storage and still
 * mapped in lib/image-urls.ts - see the note there - so a video campaign is a
 * swap back to the <video> version of this file in git history, not a
 * re-upload. */
const DESKTOP_HERO_WIDTH = 2100
const DESKTOP_HERO_HEIGHT = 900
const MOBILE_HERO_WIDTH = 1612
const MOBILE_HERO_HEIGHT = 2867

/** Widths offered per breakpoint. Every one is in next.config's `deviceSizes`
 * ([640, 750, 828, 1080, 1200, 1920, 2048, 3840]) and the quality is one of its
 * `qualities`; the optimizer 400s on anything else.
 *
 * Each list also stops at or below its cut's native width - 1200 is the last
 * deviceSize under the mobile cut's 1612, 2048 the last under the desktop
 * cut's 2100 - so no width here is pure upscale. */
const HERO_QUALITY = 85
const DESKTOP_HERO_WIDTHS = [1200, 1920, 2048] as const
const MOBILE_HERO_WIDTHS = [640, 828, 1080, 1200] as const

function srcSetFor(src: string, widths: readonly number[]): string {
  return widths
    .map((w) => `${getOptimizedRemoteImageUrl(src, w, HERO_QUALITY)} ${w}w`)
    .join(', ')
}

export default function HomeHero({ lng }: HomeHeroProps) {
  const desktopSrc = getHomeHeroDesktopImageUrl()
  const mobileSrc = getHomeHeroMobileImageUrl()

  // Names what is on screen, which is the "Winter Sale / dropping now" lockup
  // in both cuts. The href below points at the `new-collection` campaign by
  // decision - the link target and the artwork are allowed to differ, but the
  // accessible name has to match what a sighted visitor is looking at.
  //
  // No discount figure and no coupon code, for the same reason the promo band
  // carries none: the artwork states neither, and an aria-label that promises
  // a number the picture does not show is a worse mismatch than a short label.
  const ariaLabel =
    lng === 'he' ? 'מבצע החורף של SAKO OR' : 'SAKO OR Winter Sale'

  return (
    <ListingLink
      href={`/${lng}/collection/campaign/new-collection`}
      // pt-[51px] below md is a clearance strip for the nav bar, and it is the
      // one thing on this element that is about the artwork rather than the slot.
      //
      // The home hero is pulled up behind the transparent nav by exactly the
      // bar's flow height (NAV_BAR_PULL_UP in lib/header-layout.ts:
      // -mt-[51px] lg:-mt-[73px]) so the design's Transparent header variant
      // reveals the hero instead of page ground. That only works while the
      // artwork keeps its own top band clear, and this mobile cut does not:
      // measured on the file, the gold "Winter Sale" line starts at 4.08% of
      // the image height, which is 23px at a 320px viewport, 28px at 390px and
      // 31px at 430px - every one of them inside the 51px bar, so the
      // campaign's own name sat behind the logo at every phone width.
      //
      // The desktop cut has no such problem - its gold starts at 21.78%, i.e.
      // 72px at 768px and 134px at 1440px, clear of the 51/73px bar everywhere
      // - which is why this is md:pt-0. That breakpoint is deliberately the
      // same 768px boundary as the <source media> below, so the strip exists at
      // exactly the widths where the mobile cut is the one on screen.
      //
      // 51px, the bar's full flow height, rather than the ~28px actually
      // needed: it lands the artwork's top edge on the bar's bottom edge, so
      // there is no width left where a few rows of headline are still clipped.
      //
      // The strip carries the artwork's own ground colour, so the bar reveals a
      // tint that matches the picture below it rather than page white. Nothing
      // of the photograph is behind the bar any more, which is a real cost; the
      // proper fix is a mobile export with ~5% more headroom, and this padding
      // comes off the day one arrives.
      className="relative block bg-[#e8e8e9] pt-[51px] group md:pt-0"
      aria-label={ariaLabel}
    >
      <div className="relative aspect-[1612/2867] overflow-hidden md:aspect-[2100/900]">
        {/* Only visible for the frame or two before the artwork decodes. Sampled
         * off all four corners of both cuts, which are shot on the same
         * near-white studio ground: #e9e9e9/#e8e8e8/#ebebeb/#efefef on mobile
         * and #e5e5e7/#e8e7e9/#eae9eb/#e8e8ea on desktop, so this splits them.
         * It is also the clearance strip's colour above, which is why the seam
         * between the two is invisible. The warm #937456 the Hanukkah video
         * hero used would now flash tan against near-white. */}
        <div className="absolute inset-0 bg-[#e8e8e9]">
          {/* <picture>, not the two breakpoint-switched <Image>s that
           * CollectionGridBanner uses, for one reason: this is the LCP element
           * and therefore eager. A hidden-but-eager <img> is still fetched, so
           * that pattern would pull both cuts down on every first paint - it
           * only avoids the double fetch because its banners are lazy and a lazy
           * image inside display:none never loads. <source media> picks exactly
           * one.
           *
           * The optimizer is not given up to get that: every URL here is a
           * /_next/image request (see getOptimizedRemoteImageUrl), so these are
           * still served as AVIF/WebP at per-breakpoint widths. */}
          <picture>
            <source
              media="(min-width: 768px)"
              srcSet={srcSetFor(desktopSrc, DESKTOP_HERO_WIDTHS)}
              sizes="100vw"
              width={DESKTOP_HERO_WIDTH}
              height={DESKTOP_HERO_HEIGHT}
            />
            <img
              src={getOptimizedRemoteImageUrl(
                mobileSrc,
                MOBILE_HERO_WIDTHS[MOBILE_HERO_WIDTHS.length - 1],
                HERO_QUALITY
              )}
              srcSet={srcSetFor(mobileSrc, MOBILE_HERO_WIDTHS)}
              sizes="100vw"
              // Intrinsic size of the mobile cut, which is the <img>'s own
              // source. The box above already fixes the layout at both
              // breakpoints, so these are belt-and-braces against a
              // missing-CSS first paint.
              width={MOBILE_HERO_WIDTH}
              height={MOBILE_HERO_HEIGHT}
              alt=""
              // The campaign copy is inside the artwork, and the link that wraps
              // it carries the aria-label, so an alt here would say it twice.
              aria-hidden="true"
              fetchPriority="high"
              decoding="async"
              className="h-full w-full object-cover object-center"
            />
          </picture>
        </div>
      </div>
    </ListingLink>
  )
}
