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
    // BLACK WEEK line before it - the longest this band has carried. Measured
    // in Chromium on the production build, at 2x, Hebrew: it sets on ONE line
    // from 360px up (band 38px, as before) and wraps to two only at 320px,
    // where the band becomes 50px and the hero starts 12px lower. From 768px
    // up it is one line in the designed 26px. No horizontal overflow at 320,
    // 360, 390, 414, 768, 1024 or 1440.
    //
    // That wrap costs no CLS, which is the only reason it is acceptable. The
    // measured 0.027 on an earlier long draft came from ROTATION: two promos
    // of different heights swapping every 4s grew and shrank the band and
    // walked the hero down the page with it. This is the only promo in the
    // list, so `items.length <= 1` skips the rotation interval entirely (see
    // the effect below) and the height is whatever it is on first paint and
    // then static. A second promo must not be added beside this one without
    // either matching its line count or re-measuring.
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
    // not have one - this is the only promo and expireMode defaults to
    // 'remove', so a countdown reaching zero would delete the message and
    // leave an empty black strip where the band was.
  },
  // The old "New Drop" line lived here, parked for the Election Sale and still
  // parked. It is not being restored alongside the delivery line above: one
  // promo means the rotation interval is skipped entirely (items.length <= 1),
  // so the band's height is settled on first paint. Bringing a second line back
  // starts the 4s rotation, and the delivery line is long enough to wrap on a
  // narrow phone - so the two would swap between a one-line and a two-line band
  // and walk the hero down the page, which is the 0.027 CLS described above.
  // Add one only with a line count that matches, or after re-measuring.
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

  // Countdown state (only for the active promo when it has countdownEnd).
  const [countdownText, setCountdownText] = useState<string>('')
  const [countdownVisible, setCountdownVisible] = useState(false)
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Keep internal list in sync if parent passes a new array.
  useEffect(() => {
    setItems(promos.filter(Boolean))
    setActiveIndex(0)
  }, [promos])

  const activeItem = items.length > 0 ? items[Math.min(activeIndex, items.length - 1)] : null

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

  // Countdown ticking for active promo only.
  useEffect(() => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current)
      countdownIntervalRef.current = null
    }
    if (!activeItem) {
      setCountdownText('')
      setCountdownVisible(false)
      return
    }
    const endTs = parseCountdownEnd(activeItem.countdownEnd)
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
          setItems((prev) => {
            const next = prev.filter((_, i) => i !== activeIndex)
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
  }, [activeItem, activeIndex, expireMode])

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
                narrow phone is allowed to push it taller rather than be hidden. */}
            <div className="w-full max-w-[720px]">
              <div className="flex min-h-[24px] items-center justify-center px-2 text-center sm:min-h-[26px]">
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
