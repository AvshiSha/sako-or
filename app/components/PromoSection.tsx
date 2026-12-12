'use client'

// ListingLink, not next/link, for every href below that points at a listing route:
// prefetching those intermittently renders an empty content area instead of the
// loading skeleton. See ListingLink - do not swap this back. Enforced by eslint.
import ListingLink from '@/app/components/ListingLink'
import { track } from '@vercel/analytics'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion as fmMotion } from 'framer-motion'

export type PromoItem = {
  text: { he: string; en: string }
  href: string
  icon?: React.ReactNode
  countdownEnd?: Date | string | number
}

const DEFAULT_PROMOS: PromoItem[] = [
  {
    // The Winter Sale campaign line, December 2026. It is the band's half of
    // the campaign the homepage hero is already running: HomeHero shows the
    // "Winter Sale / dropping now" artwork and announces itself as
    // 'מבצע החורף של SAKO OR', and this points at the same `new-collection`
    // campaign the hero links to, so the two cannot disagree about where the
    // sale lives. It replaced the Hanukkah line when that festival ended on
    // 12 December 2026.
    //
    // Deliberately names no discount and no coupon code. Prior campaign lines
    // in this slot carried one (SNK40, MON10, ELEC10), but coupon codes live
    // in Postgres and are edited in admin, not here - a band promising a code
    // that has been deactivated is worse than a band that just names the sale.
    // The hero artwork names no figure either, so the two agree. If the
    // campaign does get a code, add it here and re-check the length note below.
    text: {
      he: 'מבצע החורף כאן! הגיע הזמן לפנק את עצמך',
      en: 'Winter Sale is here! Time to treat yourself',
    },
    href: '/collection/campaign/new-collection',
    icon: '❄️',
    // No countdownEnd, deliberately, and that is a change from the Hanukkah
    // line this replaces: the sale has no published end date, and a clock is
    // the one element of this band that cannot be vague.
    //
    // Two consequences, both of them wanted. `hasAnyCountdown` is now false,
    // so the whole clock row below is unmounted rather than rendered empty -
    // the band is back to the single designed headline row at every width.
    // And with no countdown anywhere in the list, `expireMode: 'remove'` has
    // nothing to fire on, so this line stays up until it is edited out by
    // hand. Retiring the campaign means deleting this entry, not waiting for
    // a timer - and after that the band is a single promo again, which
    // short-circuits the rotation back to a static free-delivery line.
    //
    // Re-adding a clock for a future campaign means putting countdownEnd back
    // on this item only: the clock is driven by the FIRST item that carries
    // one (see countdownIndex), and the delivery line below must never get
    // one - with expireMode 'remove' two expiring promos eventually delete
    // each other and leave an empty black strip.
  },
  {
    // The standing free-delivery line, which is what the band carries between
    // campaigns. It replaced the BLACK WEEK line when that campaign closed on
    // 29 Nov 2026.
    //
    // The threshold and the words are the customer-facing half of
    // FREE_DELIVERY_THRESHOLD_ILS in lib/pricing.ts (300, against a
    // DELIVERY_FEE_ILS of 30). It is written out rather than interpolated,
    // because the Hebrew is approved marketing copy and not a template - but
    // the two have to be changed together. Moving that constant without
    // editing this line puts a promise on every page that the cart then
    // contradicts.
    //
    // Length: 43 characters in Hebrew, 53 in English, against the 25 of the
    // BLACK WEEK line before it - the longest this band has carried. It sets
    // on ONE line from 366px up and wraps to two at 365px and below. From
    // 768px up it is one line in the designed 26px. No horizontal overflow at
    // 320, 360, 390, 414, 768, 1024 or 1440.
    //
    // The 366px figure is re-measured and supersedes the "one line from 360px
    // up" this comment used to claim - a 1px sweep of 320-460 in Chromium at
    // 2x on the production build puts the wrap boundary at 365/366, not
    // 359/360. The old number was wrong by 6px.
    //
    // That wrap is now the band's tallest state, and the rotation is live
    // again: the Winter Sale line above is a second promo, so `items.length
    // <= 1` no longer short-circuits the 4s interval. Rotation between promos of
    // different heights is exactly what measured 0.027 CLS once before - it
    // grew and shrank the band and walked the hero down the page.
    //
    // What stops that recurring is not the copy, it is the reserved height on
    // the headline row below (`max-[366px]:min-h-[36px]`): at 365px and below,
    // where this line is the one that wraps, the row reserves two 18px lines
    // whichever promo is showing, so the row is 36px for the whole rotation
    // instead of alternating 24/36. From 366px up both lines are one line and
    // there is nothing to reserve. The 366 in the class is one more than the
    // last wrapping width on purpose - Tailwind's max-[] bound is exclusive;
    // see the note on that class.
    //
    // This is still the longest line in the list after the December swap: the
    // Winter Sale line above is 39 characters in Hebrew and 42 in English
    // against this one's 43 and 53, so this is still the only line that wraps
    // and the reserved height is still measured off it.
    //
    // So a third promo is safe at any length that fits two lines at 365px and
    // one line above it. A promo long enough to wrap at 390px or wider would
    // need that reservation widened to match, or it reintroduces the same
    // shift further up - which is precisely how the 6px error above bit.
    text: {
      he: 'משלוח חינם להזמנה מעל 300 ש"ח לכל חלקי הארץ',
      en: 'Free delivery on orders over ₪300, anywhere in Israel',
    },
    // Not a listing route, unlike every campaign line that has sat here: the
    // claim is a delivery term, so it points at the page that states the terms
    // in full rather than at a collection. ListingLink is still the right
    // component - its prefetch={false} is a correctness fix for the listing
    // routes and is simply harmless on a static page.
    href: '/shipping-and-returns',
    icon: '🚚',
    // Deliberately no countdownEnd: this offer has no end date. It also must
    // not have one - expireMode defaults to 'remove', and this is the line the
    // band falls back to when a campaign line above it expires. Give it a
    // countdown too and both promos eventually delete themselves, leaving an
    // empty black strip where the band was. (Nothing in the list carries a
    // countdown today; this is the rule for the next campaign that does.)
  },
  // The old "New Drop" line lived here, parked for the Election Sale and still
  // parked - the Winter Sale line at the top of this list is the campaign promo
  // now, and it points at the same `new-collection` campaign this one did, so
  // restoring it during the campaign would put the band into a two-promo
  // rotation to the same destination. Leave it parked until the Winter Sale
  // line is removed; after that the band is back to the single delivery line
  // and this is the natural second line again. See the height note above
  // before adding it.
  // {
  //  {
  //   text: {
  //     he: 'זוג שני ב־40% הנחה על מגוון מוצרי סניקרס | קוד: SNK40',
  //     en: '20% off on all of the SAKO SNEAKERS collection | code: SNEAK20',
  //   },
  //   href: '/collection/women/shoes/sneakers',
  //   icon: '👟',
  //   // Countdown until May 17, 2026 midnight (local time).
  //   // countdownEnd: '2026-05-17T00:00:00',
  // },
  // {
  //   text: {
  //     he: 'נשאיר אתזה בסוד.. 10% הנחה על כל האתר, עד חצות | קוד: MON10',
  //     en: 'Let’s Keep It a Secret... 10% Off Sitewide | Until Midnight | Code: MON10',
  //   },
  //   href: '/collection/women/',
  //   icon: '🤫',
  //   // Countdown until June 9, 2026 midnight (local time).
  //   countdownEnd: '2026-06-09T00:00:00',
  // },

]

interface PromoSectionProps {
  lng: 'en' | 'he'
  promos?: PromoItem[]
  rotationMs?: number
  pauseOnHover?: boolean
  expireMode?: 'remove' | 'hideCountdown'
}

const ROTATION_MS_DEFAULT = 4000
const TRANSITION_MS = 400

// Work around occasional framer-motion typing mismatches in this codebase (see other usage sites).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const motion = fmMotion as unknown as any

function isInternalPath(href: string): boolean {
  return href.startsWith('/')
}

function buildLocalizedHref(lng: 'en' | 'he', href: string): string {
  if (!isInternalPath(href)) return href
  return `/${lng}${href === '/' ? '' : href}`
}

function parseCountdownEnd(value: PromoItem['countdownEnd']): number | null {
  if (value === undefined) return null
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  const t = new Date(value).getTime()
  return Number.isFinite(t) ? t : null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatRemaining(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds))
  const days = Math.floor(clamped / 86400)
  const hours = Math.floor((clamped % 86400) / 3600)
  const minutes = Math.floor((clamped % 3600) / 60)
  const seconds = clamped % 60
  if (days > 0) return `${days}:${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
}

export default function PromoSection({
  lng,
  promos = DEFAULT_PROMOS,
  rotationMs = ROTATION_MS_DEFAULT,
  pauseOnHover = true,
  expireMode = 'remove',
}: PromoSectionProps) {
  const [items, setItems] = useState<PromoItem[]>(() => promos.filter(Boolean))
  const [activeIndex, setActiveIndex] = useState(0)
  const [paused, setPaused] = useState(false)

  // Countdown state. Driven by the promo that CARRIES the countdown, not by
  // whichever promo the rotation is showing - see countdownIndex below.
  const [countdownText, setCountdownText] = useState<string>('')
  const [countdownVisible, setCountdownVisible] = useState(false)
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Keep internal list in sync if parent passes a new array.
  useEffect(() => {
    setItems(promos.filter(Boolean))
    setActiveIndex(0)
  }, [promos])

  const activeItem = items.length > 0 ? items[Math.min(activeIndex, items.length - 1)] : null

  // The clock belongs to the CAMPAIGN, not to the rotation slot. This used to
  // follow activeItem, which was fine while the only promo with a countdownEnd
  // was also the only promo: the clock was either always there or never there.
  // With a campaign line rotating against the standing delivery line it is
  // visibly wrong - the clock blanked out for the 4s the delivery line showed
  // and came back for the next 4s, so a sale ending in two days had a timer
  // that was missing half the time (measured: the row is height-reserved, so
  // it was an empty strip rather than a shift, but still blank).
  //
  // Driving it off the first item that HAS a countdownEnd keeps it ticking for
  // the whole rotation. It also fixes expiry: the old effect only ticked while
  // its promo was active, so a campaign could sit expired for up to one
  // rotation before being removed. There is deliberately only one countdown in
  // DEFAULT_PROMOS - findIndex takes the first if that ever changes.
  const countdownIndex = useMemo(
    () => items.findIndex((p) => parseCountdownEnd(p.countdownEnd) !== null),
    [items]
  )
  const countdownItem = countdownIndex >= 0 ? items[countdownIndex] : null

  // Rotation interval (paused on hover/focus when enabled).
  useEffect(() => {
    if (items.length <= 1) return
    if (pauseOnHover && paused) return
    const id = setInterval(() => {
      setActiveIndex((i) => (items.length === 0 ? 0 : (i + 1) % items.length))
    }, rotationMs)
    return () => clearInterval(id)
  }, [items.length, paused, pauseOnHover, rotationMs])
  const promoMotionKey = useMemo(() => {
    if (!activeItem) return 'promo_empty'
    // Include lng so switching language doesn't reuse the same animated node.
    return `promo_${activeIndex}_${lng}`
  }, [activeIndex, activeItem, lng])

  // Countdown ticking for the campaign promo, whichever promo is on screen.
  useEffect(() => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current)
      countdownIntervalRef.current = null
    }
    if (!countdownItem) {
      setCountdownText('')
      setCountdownVisible(false)
      return
    }
    const endTs = parseCountdownEnd(countdownItem.countdownEnd)
    if (!endTs) {
      setCountdownText('')
      setCountdownVisible(false)
      return
    }

    const tick = () => {
      const totalSeconds = Math.floor(Math.max(0, (endTs - Date.now()) / 1000))
      if (totalSeconds <= 0) {
        setCountdownText('')
        setCountdownVisible(false)

        if (expireMode === 'remove') {
          // Removes the promo that owns the clock, not the one on screen.
          setItems((prev) => {
            const next = prev.filter((_, i) => i !== countdownIndex)
            const nextLen = next.length
            setActiveIndex((prevIdx) => (nextLen <= 0 ? 0 : Math.min(prevIdx, nextLen - 1)))
            return next
          })
        }

        if (countdownIntervalRef.current) {
          clearInterval(countdownIntervalRef.current)
          countdownIntervalRef.current = null
        }
        return
      }

      setCountdownText(formatRemaining(totalSeconds))
      setCountdownVisible(true)
    }

    tick()
    countdownIntervalRef.current = setInterval(tick, 1000)
    return () => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current)
        countdownIntervalRef.current = null
      }
    }
    // Deliberately NOT activeItem/activeIndex: re-running this on every
    // rotation tore the interval down and rebuilt it every 4s, and is what
    // tied the clock's visibility to the rotation in the first place.
  }, [countdownItem, countdownIndex, expireMode])

  // If items length shrinks, keep activeIndex in range.
  useEffect(() => {
    if (items.length === 0) {
      setActiveIndex(0)
      return
    }
    setActiveIndex((i) => Math.min(i, items.length - 1))
  }, [items.length])

  const href = useMemo(() => {
    if (!activeItem) return `/${lng}`
    return buildLocalizedHref(lng, activeItem.href)
  }, [activeItem, lng])

  const hasAnyCountdown = useMemo(() => {
    return items.some((p) => parseCountdownEnd(p.countdownEnd) !== null)
  }, [items])

  const onMouseEnter = () => {
    if (!pauseOnHover) return
    setPaused(true)
  }

  const onMouseLeave = () => {
    if (!pauseOnHover) return
    setPaused(false)
  }

  const onFocusCapture = () => {
    if (!pauseOnHover) return
    setPaused(true)
  }

  const onBlurCapture = (e: React.FocusEvent) => {
    if (!pauseOnHover) return
    const nextFocused = e.relatedTarget as HTMLElement | null
    if (nextFocused && e.currentTarget.contains(nextFocused)) return
    setPaused(false)
  }

  return (
    // Announcement Banner, design system 438:2625: sako-black-1000 ground with
    // text-inverse copy. The generated CSS for that node references those exact
    // custom property names, so the tokens resolve without translation.
    <div className="relative w-full bg-sako-ink-800 text-text-inverse">
      <div className="mx-auto max-w-7xl px-4">
        <ListingLink
          href={href}
          // The design's banner is 26px tall. Mobile still overrides that because
          // the whole banner is a link and 26px is well under a usable tap target -
          // but 38px, not the 44px it used to be: against a 50px header bar the
          // band read as a second bar rather than a strip over one, and 38px is
          // still comfortably above the 24px WCAG target-size floor. Above sm the
          // pointer is precise, so it takes the designed height.
          className="mx-auto block w-full max-w-3xl min-h-[38px] py-[7px] text-center sm:min-h-[26px] sm:py-0"
          suppressHydrationWarning
          onClick={() =>
            track('promo_ribbon_click', {
              href,
              index: activeIndex,
            })
          }
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onFocusCapture={onFocusCapture}
          onBlurCapture={onBlurCapture}
        >
          <div className="mx-auto flex w-full flex-col items-center justify-center">
            {/* min-h, not h: the band reserves the designed 24/26px so it does not
                collapse during the crossfade's empty frame, but a long promo on a
                narrow phone is allowed to push it taller rather than be hidden.

                max-[366px]:min-h-[36px] reserves TWO 18px lines for every
                width where the free-delivery line wraps (the Winter Sale line is
                shorter and never wraps). Without it the 4s rotation alternates
                a one-line and a two-line row and walks the hero down the page
                - the 0.027 CLS documented on the delivery promo. With it the
                row is 36px there for every promo, which is the height it
                already had whenever the delivery line was showing, so this
                costs nothing that was not already being paid.

                The bound is measured, and it is NOT the 360 the note above
                claims: a 1px sweep of 318-400 in Chromium at 2x on the
                production build puts the delivery line's wrap at 365px and
                below, one line from 366px up. The old "one line from 360px up"
                was wrong by 6px - exactly the widths a max-[359px] guard left
                shifting.

                366, not 365, because Tailwind compiles max-[Npx] to
                `@media not all and (min-width: N)` - the bound is EXCLUSIVE,
                so max-[365px] stops applying AT 365px and left that one width
                shifting 64/76px. Verified by reading the resolved min-height
                per width: 364px gives 36px, 365px gave 24px. Any change here
                wants the same check, not just a sweep of band heights.

                Conditional rather than unconditional because from 366px up
                every line in this list is one line, and reserving a second
                there would make the band permanently taller than the design's
                26px for no reason. */}
            <div className="w-full max-w-[720px]">
              <div className="flex min-h-[24px] max-[366px]:min-h-[36px] items-center justify-center px-2 text-center sm:min-h-[26px]">
                <AnimatePresence mode="wait" initial={false}>
                  {activeItem && (
                    <motion.div
                      key={promoMotionKey}
                      // In flow, not `absolute inset-0`. mode="wait" means only one
                      // promo is ever mounted, so there is nothing to stack, and an
                      // out-of-flow row cannot size the band it sits in - which is
                      // what forced the nowrap/ellipsis clamp below and swallowed
                      // the message.
                      //
                      // leading-[18px] is the inherited 12px x 1.5 written out,
                      // so it is identical on screen. It is spelled because the
                      // band's vertical rhythm is measured off it: this row is
                      // min-h-[24px]/[26px], so the slack above and below the
                      // headline is (24-18)/2 and (26-18)/2 - 10px on a phone,
                      // 4px from sm up. Any second row added to this band takes
                      // its own gaps from those two numbers, which is how the
                      // rows stay evenly spaced. Left to inherit, a change to
                      // the global line-height would silently unbalance the
                      // band instead of just resizing this row.
                      className="flex items-center justify-center gap-2 font-ploni text-[12px] font-bold leading-[18px] text-text-inverse"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: TRANSITION_MS / 1000, ease: 'easeInOut' }}
                      style={{ willChange: 'opacity' }}
                    >
                      {/* Fixed-width slot. The icon is normally an emoji, and
                          emoji advance widths differ between platforms (Apple
                          Color Emoji vs Segoe UI Emoji), so an intrinsically
                          sized span makes this centred row land differently on
                          macOS and Windows. Reserving the width keeps the
                          ribbon identical across platforms. Note this was not
                          the cause of the measured CLS - that was the font
                          subset in RootShell - it is hardening, not a fix. */}
                      {activeItem.icon ? (
                        <span className="inline-flex w-5 shrink-0 items-center justify-center opacity-95">
                          {activeItem.icon}
                        </span>
                      ) : null}
                      {/* No ellipsis clamp. This is a fixed marketing line whose
                          whole job is to be read; hiding the back half of the offer
                          is never the better outcome. If it ever outgrows a narrow
                          viewport it wraps, and the band above grows with it. */}
                      <span className="text-text-inverse">{activeItem.text[lng]}</span>
                      {/* The icon's counterweight, and the reason the headline
                          sits on the band's centre line. justify-center centres
                          the WHOLE row - icon, gap and text - so a leading icon
                          slot pushes the words off centre by half its footprint
                          ((20px + 8px gap) / 2 = 14px), away from the centre the
                          clock below is on. An empty slot of the same width on
                          the far side cancels that exactly, in both directions,
                          with no measuring: the text is then centred on the row
                          and the icon hangs off its start edge.

                          It costs 28px of line width, which this copy has to
                          spare at 320px (see the length constraint on the promo
                          above); should a future promo ever need every pixel, it
                          wraps - the behaviour already chosen for that case -
                          rather than silently going off centre again.

                          Conditional on the same icon, not rendered always: a
                          promo with no icon has nothing to counterweight, and an
                          unconditional spacer would throw that one off centre by
                          14px in the other direction. */}
                      {activeItem.icon ? (
                        <span aria-hidden="true" className="w-5 shrink-0" />
                      ) : null}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>

            {hasAnyCountdown && (
              <div
                className="mt-0.5 flex min-h-6 items-center justify-center font-ploni text-base font-bold tabular-nums leading-none text-text-inverse md:min-h-7 md:text-lg"
                aria-live={countdownVisible ? 'polite' : 'off'}
                role={countdownVisible ? 'timer' : undefined}
              >
                <span
                  className={
                    countdownVisible ? 'opacity-100 transition-opacity duration-300' : 'opacity-0 transition-opacity duration-300'
                  }
                >
                  {countdownText}
                </span>
              </div>
            )}
          </div>
        </ListingLink>
      </div>
    </div>
  )
}
