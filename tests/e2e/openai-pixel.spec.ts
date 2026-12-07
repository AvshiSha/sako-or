import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { test, expect, type Page, type BrowserContext } from '@playwright/test'

/**
 * OpenAI Ads Measurement Pixel — the five events, asserted on the payloads the
 * browser actually hands the SDK.
 *
 * Why a browser test and not a unit test: `lib/openaiPixel.test.ts` already
 * covers the payload builders in isolation (agorot, per-unit vs whole-action
 * `amount`, the `event_id` position, the consent gate). What it cannot see is
 * whether the events are wired to the right moments — one install per document,
 * one `page_viewed` per navigation and not per rerender, the catalogue id rather
 * than the surface's GA4 `item_id`, one `checkout_started` per attempt, and
 * `order_created` only once the backend has confirmed the payment.
 *
 * ## Nothing here touches production
 *
 * `bzrcdn.openai.com` (the SDK) and `bzr.openai.com` (event pings) are both
 * answered locally, so no event reaches the real pixel and a verification run
 * never shows up in Ads Manager as organic traffic. Because the real SDK never
 * loads, `window.oaiq` stays the bootstrap's queue stub and the recorder below
 * sees every call verbatim. Meta, GTM and Firebase are stubbed the same way the
 * other specs in this directory stub them.
 *
 * Run against a **production build**, never `next dev` — see README.md.
 */

/* ------------------------------------------------------------------ fixtures */

/**
 * The same product the ViewContent spec uses: four in-stock colours, numeric
 * sizes, and a price that spec already pins at ₪499.
 */
const PRODUCT = {
  baseSku: '5124-5317',
  colour: 'black',
  price: 499,
  size: '38',
} as const

/** What the PDP reports to GA4, and therefore what must NOT be sent as the catalogue id. */
const GA4_PDP_ITEM_ID = `${PRODUCT.baseSku}-${PRODUCT.colour}-${PRODUCT.size}`
/** The feed row: one per colour variant. */
const FEED_ID = `${PRODUCT.baseSku}-${PRODUCT.colour}`

const CART_SKU = 'QA-OAI-1'
const CART_COLOUR = 'black'
const UNIT_PRICE = 699
const FAKE_UID = 'qa-oai-uid'

const CART_LINE = {
  sku: CART_SKU,
  name: { he: 'נעל בדיקה', en: 'QA Shoe' },
  price: UNIT_PRICE,
  salePrice: null,
  currency: 'ILS',
  image: '',
  size: '40',
  color: CART_COLOUR,
  quantity: 2,
  stock: 10,
  finalQuantity: 2,
  outOfStock: false,
}

const CONFIRMED_ORDER = {
  orderNumber: 'QA-OAI-ORDER-1',
  /** 2 × ₪224.95 of goods + ₪30 delivery. */
  total: 479.9,
  unitPrice: 224.95,
  quantity: 2,
} as const

function firebaseApiKey(): string {
  for (const file of ['.env.local', '.env']) {
    try {
      const match = readFileSync(resolve(process.cwd(), file), 'utf8').match(
        /^NEXT_PUBLIC_FIREBASE_API_KEY\s*=\s*"?([^"\r\n]+)"?/m
      )
      if (match?.[1]) return match[1].trim()
    } catch {
      // Not present in this checkout; try the next one.
    }
  }
  throw new Error('NEXT_PUBLIC_FIREBASE_API_KEY not found in .env.local or .env')
}

/* ------------------------------------------------------------------- helpers */

type OaiqCall = unknown[]

interface MeasuredEvent {
  name: string
  data: Record<string, any>
  options?: Record<string, any>
}

/**
 * Records every `oaiq(...)` call and keeps the real SDK off the network.
 *
 * The property trap, rather than a pre-installed stub, is the only thing that
 * works here: the <head> bootstrap starts with `if (w.oaiq) return;`, so a stub
 * assigned up front would suppress the installation this test is trying to
 * observe. Instead `window.oaiq` is a getter that reads undefined until the
 * bootstrap assigns its queue function, and a setter that captures it — after
 * which the getter hands out a recording wrapper that forwards to it.
 *
 * `q` is forwarded because the SDK stub exposes its own buffer there.
 */
async function installOaiqRecorder(page: Page): Promise<void> {
  await page.route('**/bzrcdn.openai.com/**', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  )
  await page.route('**/bzr.openai.com/**', route =>
    route.fulfill({ status: 200, contentType: 'image/gif', body: '' })
  )

  await page.addInitScript(() => {
    const calls: unknown[][] = []
    ;(window as any).__oaiqCalls = calls

    let inner: any
    const wrapper = function (this: unknown, ...args: unknown[]) {
      try {
        calls.push(JSON.parse(JSON.stringify(args)))
      } catch {
        calls.push(args.map(String))
      }
      if (typeof inner === 'function') return inner.apply(this, args)
      return undefined
    }

    Object.defineProperty(window, 'oaiq', {
      configurable: true,
      get() {
        return inner === undefined ? undefined : wrapper
      },
      set(value) {
        inner = value
        Object.defineProperty(wrapper, 'q', {
          configurable: true,
          get: () => inner?.q,
          set: (v: unknown) => {
            if (inner) inner.q = v
          },
        })
      },
    })
  })
}

/** Keeps every other tag off the network, for the same reason as above. */
async function stubOtherTags(page: Page): Promise<void> {
  await page.route('**/connect.facebook.net/**', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  )
  await page.route('**/facebook.com/tr**', route =>
    route.fulfill({ status: 200, contentType: 'image/gif', body: '' })
  )
  await page.route('**/www.googletagmanager.com/**', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  )
}

async function allCalls(page: Page): Promise<OaiqCall[]> {
  return page.evaluate(() => (window as any).__oaiqCalls ?? [])
}

async function measured(page: Page, name?: string): Promise<MeasuredEvent[]> {
  const calls = await allCalls(page)
  return calls
    .filter(call => call[0] === 'measure')
    .map(call => ({
      name: call[1] as string,
      data: (call[2] ?? {}) as Record<string, any>,
      options: call[3] as Record<string, any> | undefined,
    }))
    .filter(event => (name ? event.name === name : true))
}

/**
 * Marks the cookie notice as already seen, so the banner never renders.
 *
 * Not a consent step — the Pixel is on the Meta tier and grants consent in the
 * <head> snippet, so these events fire with or without this. It is here because
 * the banner is `fixed inset-x-0 bottom-0 z-50` and can sit over a control a
 * test wants to click, and because it auto-dismisses on an 8-second timer that
 * would otherwise re-render the page in the middle of an assertion.
 */
async function dismissCookieNotice(context: BrowserContext, baseURL: string): Promise<void> {
  const { hostname } = new URL(baseURL)
  await context.addCookies([
    { name: 'cookie_notice_seen', value: 'true', domain: hostname, path: '/' },
  ])
}

const pageViewIds = async (page: Page): Promise<string[]> =>
  (await measured(page, 'page_viewed')).map(event => event.data?.contents?.[0]?.id)

/**
 * The first same-origin link on the page that leads somewhere else under the
 * given locale, for driving a real soft navigation.
 *
 * `page.goto` would be a full document load, which resets the recorder and so
 * cannot distinguish "fires on client-side navigation" from "fires on load".
 */
async function firstInAppHref(page: Page, currentPath: string): Promise<string | null> {
  return page.evaluate(current => {
    const prefix = `${current.split('/').slice(0, 2).join('/')}/`
    const anchors = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[]
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') || ''
      if (!href.startsWith(prefix)) continue
      if (href.includes('?') || href.includes('#')) continue
      if (href === current) continue
      return href
    }
    return null
  }, currentPath)
}

/** The last GA4 event of a given name on the dataLayer. */
async function lastDataLayerEvent(page: Page, name: string): Promise<any> {
  return page.evaluate(
    eventName =>
      ((window as any).dataLayer ?? [])
        .filter((entry: any) => entry?.event === eventName)
        .pop() ?? null,
    name
  )
}

/** The PDP buy-box CTA. Anchored and visibility-filtered — see tracking-regression.spec.ts. */
const addToCartCta = (page: Page) =>
  page
    .getByRole('button', {
      name: /^(הוסף לעגלה|Add to Cart|בחרי מידה|Select Size|אזל מהמלאי|Out of Stock|מוסיף לעגלה\.\.\.|Adding to Cart\.\.\.)$/,
    })
    .filter({ visible: true })
    .first()

const sizeCell = (page: Page, size: string) =>
  page
    .getByRole('button', { name: new RegExp(`^${size}( —|$)`) })
    .filter({ visible: true })
    .first()

/** Analytics is deferred to idle, so every assertion needs room past that. */
const SETTLE_MS = 8_000

/**
 * Warms every route the suite drives, once per worker.
 *
 * `next start` serves a route's first request slowly — it still resolves the
 * route, hits Firestore and warms its module graph — and this suite is serial
 * by config, so without this the first test to touch each route pays that cost
 * inside its own timeout. On a cold server that showed up as seven failures
 * (the cookie banner not yet painted, the checkout CTA not yet rendered) which
 * all passed on the immediate re-run: a flaky suite reporting a cold cache as a
 * tracking defect, which is worse than a slow one.
 */
test.beforeAll(async ({ request }) => {
  const routes = [
    '/he',
    '/en',
    '/he/cart',
    '/he/checkout',
    '/he/collection',
    `/he/product/${PRODUCT.baseSku}/${PRODUCT.colour}`,
    '/Success',
  ]
  await Promise.all(routes.map(route => request.get(route).catch(() => undefined)))
})

/* ------------------------------------------------------- 1. the installation */

test.describe('the Pixel is installed once per document', () => {
  test('one snippet, one init, consent set before it', async ({ page, context, baseURL }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)

    await page.goto('/he', { waitUntil: 'domcontentloaded' })

    // Both root layouts render RootShell, and RootShell renders the snippet.
    // Two tags would re-run the bootstrap and re-init the pixel.
    const snippets = await page.locator('script#openai-measurement-pixel').count()
    expect(snippets, `${snippets} copies of the Pixel snippet in one document`).toBe(1)

    const calls = await allCalls(page)
    const inits = calls.filter(call => call[0] === 'init')
    expect(inits.length, `init called ${inits.length}×`).toBe(1)
    expect((inits[0][1] as any).pixelId).toBeTruthy()
    // Debug must be off in a production build unless explicitly switched on.
    expect((inits[0][1] as any).debug).toBe(false)

    // `consent` always precedes `init` — required by the docs on the gated tier,
    // and kept on this one so the two cannot drift.
    const consentIndex = calls.findIndex(call => call[0] === 'consent')
    const initIndex = calls.findIndex(call => call[0] === 'init')
    expect(consentIndex).toBeGreaterThanOrEqual(0)
    expect(consentIndex).toBeLessThan(initIndex)

    // Granted at init: the Meta tier. If this ever reads false, the build picked
    // up NEXT_PUBLIC_OPENAI_PIXEL_REQUIRE_CONSENT=true and the Pixel is waiting
    // on the cookie notice instead.
    expect(
      calls[consentIndex][1],
      'the Pixel initialised with consent denied — it is on the deferred GTM tier, not the Meta tier'
    ).toBe(true)
  })

  test('the payment-callback route group is covered too', async ({ page, context, baseURL }) => {
    // /Success is in app/(unlocalized), a different root layout from the
    // storefront. It is also where order_created fires, so an uninstalled pixel
    // here would lose every conversion.
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)

    await page.goto('/Success', { waitUntil: 'domcontentloaded' })

    expect(await page.locator('script#openai-measurement-pixel').count()).toBe(1)
    expect((await allCalls(page)).filter(call => call[0] === 'init').length).toBe(1)
  })
})

/* ------------------------------------------------------ 2. the measurement tier */

/**
 * The Pixel is on the Meta tier: it does not wait for the cookie notice, the
 * same way `lib/facebookPixel.ts` does not. These two cases are what would fail
 * if it were ever put back behind the notice by accident.
 *
 * The deferred tier's own mechanics — an event held while consent is denied and
 * flushed, not dropped, once it is granted — are covered by
 * `lib/openaiPixel.test.ts`, which can deny and grant consent directly instead
 * of driving a banner on an 8-second auto-dismiss timer.
 */
test.describe('measurement follows the Meta Pixel, not the cookie notice', () => {
  test('a first-ever visit is measured with the notice still on screen', async ({ page }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    // Deliberately NO pre-seeded cookie: a genuinely first visit, so the banner
    // renders and has not been acknowledged.

    await page.goto('/he', { waitUntil: 'domcontentloaded' })

    // Inside the banner's 8s auto-dismiss, so nothing here can be mistaken for
    // the notice having been acknowledged on a timer.
    await expect(page.getByRole('button', { name: /^(סגור|Close)$/ }).first()).toBeVisible({
      timeout: 6_000,
    })
    await expect
      .poll(async () => (await measured(page, 'page_viewed')).length, { timeout: 6_000 })
      .toBe(1)

    const calls = await allCalls(page)
    const grant = calls.findIndex(call => call[0] === 'consent' && call[1] === true)
    const firstMeasure = calls.findIndex(call => call[0] === 'measure')
    expect(grant, 'consent was never granted to the SDK').toBeGreaterThanOrEqual(0)
    expect(grant, 'an event was dispatched before consent reached the SDK').toBeLessThan(
      firstMeasure
    )
  })

  test('a conversion is measured without the notice being acknowledged', async ({ page }) => {
    // The case the tier choice actually exists for: a shopper who arrives from
    // an ad, buys, and never touches the banner.
    await installOaiqRecorder(page)
    await stubOtherTags(page)

    await page.route('**/api/payments/check-status', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'completed' }),
      })
    )
    await page.route('**/api/payments/by-low-profile-id**', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'success',
          order: {
            id: 'qa-order-id',
            orderNumber: 'QA-OAI-NOCONSENT-1',
            total: 100,
            currency: 'ILS',
            status: 'pending',
            paymentStatus: 'completed',
            createdAt: new Date().toISOString(),
            orderItems: [
              {
                productName: 'QA Shoe',
                productSku: CART_SKU,
                colorName: CART_COLOUR,
                size: '40',
                quantity: 1,
                price: 100,
                total: 100,
              },
            ],
          },
        }),
      })
    )

    await page.goto('/Success?lpid=qa-lpid-noconsent&ResponseCode=0', {
      waitUntil: 'domcontentloaded',
    })

    await expect
      .poll(async () => (await measured(page, 'order_created')).length, { timeout: 30_000 })
      .toBe(1)
  })
})

/* -------------------------------------------------------------- 3. page_viewed */

test.describe('page_viewed', () => {
  test.beforeEach(async ({ page, context, baseURL }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)
  })

  test('the initial storefront view fires exactly once', async ({ page }) => {
    await page.goto('/he', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(SETTLE_MS)

    const events = await measured(page, 'page_viewed')
    expect(events.length, `page_viewed fired ${events.length}× on one load`).toBe(1)
    expect(events[0].data.type).toBe('contents')
    expect(events[0].data.contents[0]).toMatchObject({ id: '/he', content_type: 'page' })
    // Not a monetary action: currency is only legal alongside an amount.
    expect(events[0].data.amount).toBeUndefined()
    expect(events[0].data.currency).toBeUndefined()
  })

  test('a client-side navigation fires exactly one more', async ({ page }) => {
    await page.goto('/he', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    expect(await pageViewIds(page)).toEqual(['/he'])

    const href = await firstInAppHref(page, '/he')
    if (!href) test.skip(true, 'no in-app link to navigate to')
    await page.locator(`a[href="${href}"]`).first().click()
    await page.waitForURL(url => url.pathname === href, { timeout: 30_000 })
    await page.waitForTimeout(3_000)

    // A soft navigation, so the recorder still holds the first view — this is
    // the case a `useEffect` with an empty dep array would miss entirely.
    expect(await pageViewIds(page)).toEqual(['/he', href])
  })

  test('the English storefront reports its own page ids', async ({ page }) => {
    await page.goto('/en', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)

    // The locale prefix is part of the page id, so the two storefronts stay
    // distinguishable in reporting rather than collapsed onto one path.
    expect(await pageViewIds(page)).toEqual(['/en'])
  })

  test('rerenders on the same route do not fire again', async ({ page }) => {
    await page.goto(`/he/product/${PRODUCT.baseSku}/${PRODUCT.colour}`, {
      waitUntil: 'domcontentloaded',
    })
    await expect(addToCartCta(page)).toBeVisible()

    // The PDP's realtime Firestore listener replaces `product` and
    // `currentVariant` on its initial snapshot, which is what made ViewContent
    // fire twice before it was guarded. Interact as well, so the component
    // re-renders for reasons unrelated to a navigation.
    await page.waitForTimeout(10_000)
    await sizeCell(page, PRODUCT.size).click()
    await page.waitForTimeout(3_000)

    const ids = await pageViewIds(page)
    expect(ids, `page_viewed fired ${ids.length}× on one route`).toEqual([
      `/he/product/${PRODUCT.baseSku}/${PRODUCT.colour}`,
    ])
  })

  test('a genuine return to a page already seen counts again', async ({ page }) => {
    await page.goto('/he', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)

    const href = await firstInAppHref(page, '/he')
    if (!href) test.skip(true, 'no in-app link to navigate to')
    await page.locator(`a[href="${href}"]`).first().click()
    await page.waitForURL(url => url.pathname === href, { timeout: 30_000 })
    await page.waitForTimeout(3_000)

    await page.goBack()
    await page.waitForURL(url => url.pathname === '/he', { timeout: 30_000 })
    await page.waitForTimeout(3_000)

    // The duplicate guard is time-boxed to the last route, so a real return is
    // reported — a guard built on "every route ever seen" would swallow it, and
    // a guard on "same path as last time" with no window would too.
    expect(await pageViewIds(page)).toEqual(['/he', href, '/he'])
  })
})

/* -------------------------------------------------------------- 4. items_added */

test.describe('items_added', () => {
  test.beforeEach(async ({ page, context, baseURL }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)
  })

  test('the product page sends the feed id, the per-unit price and the quantity', async ({
    page,
  }) => {
    await page.goto(`/he/product/${PRODUCT.baseSku}/${PRODUCT.colour}`, {
      waitUntil: 'domcontentloaded',
    })
    await expect(addToCartCta(page)).toBeVisible()
    await page.waitForTimeout(SETTLE_MS)

    await sizeCell(page, PRODUCT.size).click()
    await addToCartCta(page).click()
    // The mini-cart drawer is the confirmation that the cart accepted the line.
    await expect(page.getByRole('dialog').first()).toBeVisible({ timeout: 20_000 })
    await page.waitForTimeout(1_500)

    const events = await measured(page, 'items_added')
    expect(events.length, `items_added fired ${events.length}× for one click`).toBe(1)

    const event = events[0]
    expect(event.data.type).toBe('contents')
    expect(event.data.currency).toBe('ILS')
    expect(event.data.contents).toHaveLength(1)

    /**
     * Cross-checked against the GA4 payload for the same click rather than a
     * hardcoded price, for two reasons: the catalogue is live (this product's
     * price has already moved once since the spec was written), and comparing
     * the two payloads is what actually proves the conversion — same click,
     * same authoritative figures, shekels on one side and integer agorot on the
     * other.
     */
    const ga4 = await lastDataLayerEvent(page, 'add_to_cart')
    expect(ga4, 'no GA4 add_to_cart to compare against').toBeTruthy()
    const ga4Item = ga4.ecommerce.items[0]
    const unitShekels = Number(ga4Item.price)
    expect(unitShekels).toBeGreaterThan(0)

    expect(event.data.contents[0].amount).toBe(Math.round(unitShekels * 100))
    expect(Number.isInteger(event.data.contents[0].amount)).toBe(true)
    expect(event.data.contents[0].quantity).toBe(Number(ga4Item.quantity))
    expect(event.data.contents[0].currency).toBe('ILS')
    expect(event.data.contents[0].content_type).toBe('product')

    // Whole action = per unit × quantity, and GA4's own event value agrees.
    expect(event.data.amount).toBe(Math.round(Number(ga4.ecommerce.value) * 100))
    expect(event.data.amount).toBe(
      event.data.contents[0].amount * event.data.contents[0].quantity
    )

    /**
     * The id divergence is deliberate, and this is the assertion that pins it.
     * GA4 reports `${baseSku}-${colour}-${size}`; no row in the product feed has
     * a size dimension, so an ad conversion sent with that id is unattributable
     * to a product. The Pixel gets the feed row instead.
     */
    expect(ga4Item.item_id).toBe(GA4_PDP_ITEM_ID)
    expect(event.data.contents[0].id).toBe(FEED_ID)

    // No dedup key: a second add of the same product is a second real action.
    expect(event.options).toBeUndefined()
  })

  test('a second add of the same product is reported again', async ({ page }) => {
    await page.goto(`/he/product/${PRODUCT.baseSku}/${PRODUCT.colour}`, {
      waitUntil: 'domcontentloaded',
    })
    await expect(addToCartCta(page)).toBeVisible()
    await page.waitForTimeout(SETTLE_MS)

    await sizeCell(page, PRODUCT.size).click()
    await addToCartCta(page).click()
    await expect(page.getByRole('dialog').first()).toBeVisible({ timeout: 20_000 })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(1_000)

    await addToCartCta(page).click()
    await page.waitForTimeout(2_000)

    const events = await measured(page, 'items_added')
    expect(events.length, 'a legitimate repeat add was swallowed').toBe(2)
  })

  test('the quick-add drawer reports the same shape', async ({ page }) => {
    await page.goto('/he/collection', { waitUntil: 'domcontentloaded' })

    /**
     * The desktop quick-buy CTA is in the DOM for every in-stock card and only
     * faded out until the card is hovered (`opacity-0 group-hover:opacity-100`,
     * ProductCard.tsx) — opacity is not visibility, so no hover is needed to
     * find or click it. An earlier version hovered a guessed card wrapper and
     * timed out on the collection page's cold start instead.
     */
    const selectSize = page.getByRole('button', { name: /^(בחרי מידה|Select size)$/ }).first()
    await expect(selectSize).toBeVisible({ timeout: 60_000 })
    await selectSize.click()

    const drawer = page.getByRole('dialog').first()
    await expect(drawer).toBeVisible({ timeout: 20_000 })

    const size = drawer
      .getByRole('button', { name: /^(3[5-9]|4[0-6]|OS)( —|$)/ })
      .filter({ visible: true })
      .first()
    if ((await size.count()) === 0) test.skip(true, 'no selectable size in the quick-buy drawer')
    await size.click()

    // The drawer's CTA carries the line total in its own label — "הוספה לסל -
    // ₪499.00" — and reads "בחרי מידה" until a size is picked, which is why it
    // is matched by prefix rather than by the PDP's "הוסף לעגלה".
    await drawer
      // Matched by prefix, with no trailing `\b`: JavaScript's word boundary is
      // ASCII-only, so `\b` after a Hebrew character never matches.
      .getByRole('button', { name: /^(הוספה לסל|Add to bag)/ })
      .first()
      .click()
    await page.waitForTimeout(2_500)

    const events = await measured(page, 'items_added')
    expect(events.length, `items_added fired ${events.length}× for one quick-add`).toBe(1)

    const content = events[0].data.contents[0]
    // Catalogue-independent, because the collection's first card changes with
    // merchandising: the invariants are the shape, not a particular product.
    expect(events[0].data.type).toBe('contents')
    expect(events[0].data.currency).toBe('ILS')
    expect(content.content_type).toBe('product')
    expect(Number.isInteger(content.amount)).toBe(true)
    expect(content.amount).toBeGreaterThan(0)
    expect(Number.isInteger(content.quantity)).toBe(true)
    // The feed id is `${sku}-${colorSlug}` — never a bare SKU, and never with a
    // size appended.
    expect(content.id).toMatch(/^.+-[a-z0-9-]+$/)
    expect(events[0].data.amount).toBe(content.amount * content.quantity)
  })
})

/* ---------------------------------------------------------- 5. checkout_started */

test.describe('checkout_started', () => {
  /**
   * Seeds a two-line cart against a faked Firebase session and answers every
   * network edge locally. Same approach as checkout-address.spec.ts; see its
   * header for why IndexedDB has to be shadowed before the session is seeded.
   */
  async function seedCheckout(page: Page): Promise<void> {
    const apiKey = firebaseApiKey()

    await page.addInitScript(
      ({ apiKey, uid, cartLine }) => {
        try {
          Object.defineProperty(window, 'indexedDB', { get: () => undefined })
        } catch {
          // Already shadowed; the seed below still stands.
        }
        try {
          localStorage.setItem(
            `firebase:authUser:${apiKey}:[DEFAULT]`,
            JSON.stringify({
              uid,
              email: 'qa-oai@example.com',
              emailVerified: true,
              displayName: 'QA Pixel',
              isAnonymous: false,
              phoneNumber: null,
              photoURL: null,
              providerData: [
                {
                  providerId: 'password',
                  uid: 'qa-oai@example.com',
                  displayName: 'QA Pixel',
                  email: 'qa-oai@example.com',
                  phoneNumber: null,
                  photoURL: null,
                },
              ],
              stsTokenManager: {
                refreshToken: 'qa-refresh-token',
                accessToken: 'qa-access-token',
                expirationTime: Date.now() + 60 * 60 * 1000,
              },
              createdAt: String(Date.now()),
              lastLoginAt: String(Date.now()),
              apiKey,
              appName: '[DEFAULT]',
            })
          )
          localStorage.setItem('cart', JSON.stringify([cartLine]))
          localStorage.removeItem('cart_coupons')
          localStorage.removeItem('cart_points')
        } catch {
          // Private mode — surfaces as an empty cart rather than a confusing failure.
        }
      },
      { apiKey, uid: FAKE_UID, cartLine: CART_LINE }
    )

    await page.route('**/identitytoolkit.googleapis.com/**', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          users: [{ localId: FAKE_UID, email: 'qa-oai@example.com', emailVerified: true }],
        }),
      })
    )
    await page.route('**/securetoken.googleapis.com/**', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'qa-access-token',
          expires_in: '3600',
          token_type: 'Bearer',
          refresh_token: 'qa-refresh-token',
          id_token: 'qa-access-token',
          user_id: FAKE_UID,
          project_id: 'sako-or',
        }),
      })
    )
    await page.route('**/api/me/points**', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ pointsBalance: 0, points: [], totalCount: 0 }),
      })
    )
    // Without this every line hydrates as 'checking' and the summary holds at ₪0.00.
    await page.route('**/api/cart/validate', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [CART_LINE] }),
      })
    )
    // No order is created and the gateway is never reached.
    await page.route('**/api/checkout', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, checkoutId: 'qa-checkout-id' }),
      })
    )
    await page.route('**/api/payments/create-low-profile', route =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: 'intercepted by test' }),
      })
    )
  }

  test.beforeEach(async ({ page, context, baseURL }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)
    await seedCheckout(page)
  })

  test('fires once per attempt, with the charged total and the feed ids', async ({ page }) => {
    await page.goto('/he/checkout', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: /המשך לתשלום|Proceed to payment/ })).toBeVisible({
      timeout: 45_000,
    })
    await page.waitForTimeout(SETTLE_MS)

    const events = await measured(page, 'checkout_started')
    expect(events.length, `checkout_started fired ${events.length}× on one attempt`).toBe(1)

    const event = events[0]
    expect(event.data.type).toBe('contents')
    expect(event.data.currency).toBe('ILS')

    // 2 × ₪699 = ₪1398, over the ₪300 free-delivery threshold, so the charge is
    // the subtotal and nothing else. In agorot, as an integer.
    expect(event.data.amount).toBe(UNIT_PRICE * CART_LINE.quantity * 100)
    expect(Number.isInteger(event.data.amount)).toBe(true)

    expect(event.data.contents).toHaveLength(1)
    expect(event.data.contents[0]).toMatchObject({
      // Only the colour is normalised; the SKU is passed through verbatim.
      id: `${CART_SKU}-${CART_COLOUR}`,
      content_type: 'product',
      quantity: CART_LINE.quantity,
      amount: UNIT_PRICE * 100,
    })
    // Per unit, with quantity carried separately — not the line total.
    expect(event.data.contents[0].amount).not.toBe(UNIT_PRICE * CART_LINE.quantity * 100)

    expect(event.options).toBeUndefined()
  })

  test('editing the address does not start a second checkout', async ({ page }) => {
    await page.goto('/he/checkout', { waitUntil: 'domcontentloaded' })
    const payButton = page.getByRole('button', { name: /המשך לתשלום|Proceed to payment/ })
    await expect(payButton).toBeVisible({ timeout: 45_000 })
    await page.waitForTimeout(SETTLE_MS)

    expect(await measured(page, 'checkout_started')).toHaveLength(1)

    for (const [label, value] of [
      [/שם פרטי/, 'חנין'],
      [/שם משפחה/, 'בדיקה'],
      [/^טלפון/, '0529572163'],
      [/עיר/, 'אעבלין'],
      [/^רחוב/, 'אעבלין'],
    ] as Array<[RegExp, string]>) {
      await page.getByLabel(label).first().fill(value).catch(() => {})
    }
    await page.waitForTimeout(3_000)

    const events = await measured(page, 'checkout_started')
    expect(
      events.length,
      `checkout_started fired ${events.length}× — an address edit is not a new attempt`
    ).toBe(1)
  })
})

/* ------------------------------------------------------------- 6. order_created */

test.describe('order_created', () => {
  /** Answers the confirmation page's two lookups with a given payment state. */
  async function stubPaymentStatus(
    page: Page,
    status: 'success' | 'pending' | 'failed'
  ): Promise<void> {
    const order = {
      id: 'qa-order-id',
      orderNumber: CONFIRMED_ORDER.orderNumber,
      total: CONFIRMED_ORDER.total,
      currency: 'ILS',
      status: 'pending',
      paymentStatus: status === 'success' ? 'completed' : status === 'failed' ? 'failed' : 'pending',
      createdAt: new Date().toISOString(),
      orderItems: [
        {
          productName: 'QA Shoe',
          productSku: CART_SKU,
          colorName: CART_COLOUR,
          size: '40',
          quantity: CONFIRMED_ORDER.quantity,
          price: CONFIRMED_ORDER.unitPrice,
          total: CONFIRMED_ORDER.unitPrice * CONFIRMED_ORDER.quantity,
        },
      ],
    }

    await page.route('**/api/payments/by-low-profile-id**', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status, order }),
      })
    )
    await page.route('**/api/payments/check-status', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: status === 'success' ? 'completed' : status }),
      })
    )
  }

  test.beforeEach(async ({ page, context, baseURL }) => {
    await installOaiqRecorder(page)
    await stubOtherTags(page)
    await dismissCookieNotice(context, baseURL!)
    // No guard clearing here, deliberately. Playwright gives every test a fresh
    // browser context, so `sako_oai_tracked_purchases` already starts empty —
    // and an `addInitScript` that cleared it would run on EVERY document in the
    // test, including the one after a reload, which is precisely the guard the
    // refresh and back-navigation cases below exist to exercise.
  })

  test('a confirmed payment reports the order total and a deterministic event_id', async ({
    page,
  }) => {
    await stubPaymentStatus(page, 'success')

    await page.goto('/Success?lpid=qa-lpid-1&ResponseCode=0', { waitUntil: 'domcontentloaded' })
    await expect
      .poll(async () => (await measured(page, 'order_created')).length, { timeout: 30_000 })
      .toBe(1)

    const [event] = await measured(page, 'order_created')
    expect(event.data.type).toBe('contents')
    expect(event.data.currency).toBe('ILS')
    // ₪479.90 → 47990. The confirmed Order.total: goods less every discount,
    // plus the delivery fee, with VAT already inside the per-unit prices.
    expect(event.data.amount).toBe(47990)
    expect(Number.isInteger(event.data.amount)).toBe(true)
    // Deliberately NOT the sum of contents[] — delivery has no line of its own.
    expect(event.data.amount).not.toBe(
      CONFIRMED_ORDER.unitPrice * CONFIRMED_ORDER.quantity * 100
    )

    expect(event.data.contents[0]).toMatchObject({
      id: `${CART_SKU}-${CART_COLOUR}`,
      content_type: 'product',
      quantity: CONFIRMED_ORDER.quantity,
      amount: 22495,
      currency: 'ILS',
    })

    // The 4th argument, derived from the order number alone, so a server-side
    // report of the same purchase collapses into this one.
    expect(event.options).toEqual({ event_id: CONFIRMED_ORDER.orderNumber })
  })

  test('a payment still pending reports nothing', async ({ page }) => {
    await stubPaymentStatus(page, 'pending')

    await page.goto('/Success?lpid=qa-lpid-2&ResponseCode=0', { waitUntil: 'domcontentloaded' })
    // The page polls for ~16s before giving up; well inside that, nothing may
    // have been reported, because a pending order is not a confirmed sale.
    await page.waitForTimeout(6_000)

    expect(
      await measured(page, 'order_created'),
      'a pending payment was reported as a purchase'
    ).toHaveLength(0)
  })

  test('a failed payment reports nothing, even on a success-looking URL', async ({ page }) => {
    await stubPaymentStatus(page, 'failed')

    // ResponseCode=0 and the /Success path both say "paid". Only the order row
    // decides.
    await page.goto('/Success?lpid=qa-lpid-3&ResponseCode=0&amount=99999', {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForTimeout(8_000)

    expect(
      await measured(page, 'order_created'),
      'a failed payment was reported as a purchase'
    ).toHaveLength(0)
  })

  test('refreshing the confirmation page does not report a second purchase', async ({ page }) => {
    await stubPaymentStatus(page, 'success')

    await page.goto('/Success?lpid=qa-lpid-4&ResponseCode=0', { waitUntil: 'domcontentloaded' })
    await expect
      .poll(async () => (await measured(page, 'order_created')).length, { timeout: 30_000 })
      .toBe(1)

    // A fresh document, so the recorder starts empty and the only thing that can
    // suppress the event is the persistent guard.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(10_000)

    expect(
      await measured(page, 'order_created'),
      'the purchase was reported again after a refresh'
    ).toHaveLength(0)
  })

  test('a back navigation to the confirmation page does not report again', async ({ page }) => {
    await stubPaymentStatus(page, 'success')

    await page.goto('/Success?lpid=qa-lpid-5&ResponseCode=0', { waitUntil: 'domcontentloaded' })
    await expect
      .poll(async () => (await measured(page, 'order_created')).length, { timeout: 30_000 })
      .toBe(1)

    await page.goto('/he', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_000)
    await page.goBack({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(10_000)

    expect(await measured(page, 'order_created')).toHaveLength(0)
  })
})

/* ------------------------------------------------- 7. the oppref landing param */

test.describe('the oppref landing parameter survives our redirects', () => {
  test('the root redirect keeps it', async ({ request }) => {
    const response = await request.get('/?oppref=QA-OPPREF-1&gclid=x', { maxRedirects: 0 })

    expect(response.status()).toBe(308)
    const location = new URL(response.headers()['location'], 'http://127.0.0.1')
    expect(location.pathname).toBe('/he')
    expect(
      location.searchParams.get('oppref'),
      'oppref dropped — the SDK can never capture the attribution'
    ).toBe('QA-OPPREF-1')
  })

  test('the unprefixed-path redirect keeps it', async ({ request }) => {
    const response = await request.get('/collection?oppref=QA-OPPREF-2', { maxRedirects: 0 })

    expect(response.status()).toBe(308)
    const location = new URL(response.headers()['location'], 'http://127.0.0.1')
    expect(location.pathname).toBe('/he/collection')
    expect(location.searchParams.get('oppref')).toBe('QA-OPPREF-2')
  })

  test('the base-SKU product redirect keeps it', async ({ request }) => {
    const response = await request.get(`/he/product/${PRODUCT.baseSku}?oppref=QA-OPPREF-3`, {
      maxRedirects: 0,
    })

    expect(response.status()).toBe(307)
    const location = new URL(response.headers()['location'], 'http://127.0.0.1')
    expect(location.searchParams.get('oppref')).toBe('QA-OPPREF-3')
  })
})
