import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

/**
 * The parts of the OpenAI Measurement Pixel integration that can be wrong
 * silently: the agorot conversion, the per-unit vs whole-action split of
 * `amount`, the catalogue id, the deduplication key's position in the call, and
 * the consent gate's contract that a held event reports itself as NOT sent.
 *
 * `lib/openaiPixel` is a client module, so a minimal browser surface is
 * installed before it is imported. The `oaiq` stub records calls instead of
 * reaching the network.
 *
 * Debug is forced off before the import so a passing run prints nothing: the
 * helper logs every dispatch when NODE_ENV is not 'production', which it is not
 * under the test runner.
 */
process.env.NEXT_PUBLIC_OPENAI_PIXEL_DEBUG = 'false'

type OaiqCall = [string, ...unknown[]]

let calls: OaiqCall[] = []

const oaiq = (...args: OaiqCall) => {
  calls.push(args)
}

;(globalThis as any).window = { oaiq }

// Loaded with require, not a static import, so the `window` stub above is
// already in place when this client module evaluates. tsx compiles this file to
// CJS, where a top-level await is unavailable — the same reason
// `facebookPixel-purchase.test.ts` does it this way.
declare const require: (id: string) => any

const {
  toMinorUnits,
  buildOpenAiContents,
  buildOpenAiOrderEventId,
  grantOpenAiPixelConsent,
  denyOpenAiPixelConsent,
  trackOpenAiItemsAdded,
  trackOpenAiCheckoutStarted,
  trackOpenAiOrderCreated,
  trackOpenAiRegistrationCompleted,
  trackOpenAiPageViewed,
} = require('./openaiPixel') as typeof import('./openaiPixel')

const { buildCatalogFeedId } = require('./catalog-feed-id') as typeof import('./catalog-feed-id')

/** The `measure` calls recorded so far, minus the leading "measure" token. */
function measured(): Array<{ name: string; data: any; options?: any }> {
  return calls
    .filter(call => call[0] === 'measure')
    .map(call => ({ name: call[1] as string, data: call[2] as any, options: call[3] as any }))
}

beforeEach(() => {
  calls = []
  // Most cases want a granted pixel; the consent tests deny explicitly.
  denyOpenAiPixelConsent()
  calls = []
  grantOpenAiPixelConsent()
  calls = []
})

// ── Money ────────────────────────────────────────────────────────────────────

test('toMinorUnits sends shekels as integer agorot', () => {
  // The example from the brief.
  assert.equal(toMinorUnits(449.9), 44990)
  assert.equal(toMinorUnits(25.99), 2599)
  assert.equal(toMinorUnits(0), 0)
  assert.equal(toMinorUnits('1,598.00'), 159800)
})

test('toMinorUnits rounds rather than truncates float noise', () => {
  // 449.9 comes out of discount arithmetic as this.
  assert.equal(toMinorUnits(449.89999999999998), 44990)
  // Truncation would have reported 44989 — an agora short on every such order.
  assert.notEqual(toMinorUnits(449.89999999999998), 44989)
})

test('toMinorUnits drops unusable amounts instead of emitting NaN', () => {
  assert.equal(toMinorUnits(undefined), undefined)
  assert.equal(toMinorUnits(null), undefined)
  assert.equal(toMinorUnits(Number.NaN), undefined)
  assert.equal(toMinorUnits('not a price'), undefined)
  assert.equal(toMinorUnits(-10), undefined)
})

// ── Catalogue ids ────────────────────────────────────────────────────────────

test('buildCatalogFeedId matches the feed row format', () => {
  // The feed exports one row per colour variant, keyed `${sku}-${colorSlug}`.
  assert.equal(buildCatalogFeedId('0000-0000', 'black'), '0000-0000-black')
  assert.equal(buildCatalogFeedId('0000-0000', 'light-brown'), '0000-0000-light-brown')
})

test('buildCatalogFeedId normalises colour case and whitespace', () => {
  assert.equal(buildCatalogFeedId(' 0000-0000 ', ' BLACK '), '0000-0000-black')
})

test('buildCatalogFeedId falls back to the group id with no colour', () => {
  assert.equal(buildCatalogFeedId('0000-0000'), '0000-0000')
  assert.equal(buildCatalogFeedId('0000-0000', null), '0000-0000')
})

test('buildCatalogFeedId returns undefined without a sku', () => {
  assert.equal(buildCatalogFeedId(''), undefined)
  assert.equal(buildCatalogFeedId(null, 'black'), undefined)
})

// ── contents[] ───────────────────────────────────────────────────────────────

test('contents[].amount is the PER UNIT price and quantity stays separate', () => {
  const contents = buildOpenAiContents([{ id: 'SKU24680', price: 799, quantity: 2 }], 'ILS')

  assert.deepEqual(contents, [
    {
      content_type: 'product',
      id: 'SKU24680',
      quantity: 2,
      amount: 79900,
      currency: 'ILS',
    },
  ])
})

test('contents[] prefers the catalogue id over the GA4 item id', () => {
  const [content] = buildOpenAiContents(
    [{ id: '0000-0000-black-38', catalogId: '0000-0000-black', price: 100, quantity: 1 }],
    'ILS'
  )

  assert.equal(content.id, '0000-0000-black')
})

test('contents[] quantity is an integer and defaults to 1', () => {
  const contents = buildOpenAiContents(
    [{ id: 'a', price: 10 }, { id: 'b', price: 10, quantity: 2.4 }],
    'ILS'
  )

  assert.equal(contents[0].quantity, 1)
  assert.equal(contents[1].quantity, 2)
  assert.ok(Number.isInteger(contents[1].quantity))
})

test('contents[] carries no unsupported or Conversions-API-only field', () => {
  const [content] = buildOpenAiContents(
    [{ id: 'a', name: 'Boot', price: 10, quantity: 1 }],
    'ILS'
  )

  assert.deepEqual(Object.keys(content).sort(), [
    'amount',
    'content_type',
    'currency',
    'id',
    'name',
    'quantity',
  ])
})

// ── Events ───────────────────────────────────────────────────────────────────

test('items_added reports the new line only, with the whole-action amount', () => {
  trackOpenAiItemsAdded([
    { catalogId: '0000-0000-black', name: 'Leather boot', price: 449.9, quantity: 2 },
  ])

  const [event] = measured()
  assert.equal(event.name, 'items_added')
  assert.equal(event.data.type, 'contents')
  // Two units at ₪449.90 → the event is the pair, the item is one unit.
  assert.equal(event.data.amount, 89980)
  assert.equal(event.data.currency, 'ILS')
  assert.equal(event.data.contents[0].amount, 44990)
  assert.equal(event.data.contents[0].quantity, 2)
  // Repeat additions are genuinely separate actions, so no dedup key.
  assert.equal(event.options, undefined)
})

test('items_added sends nothing for an empty add', () => {
  assert.equal(trackOpenAiItemsAdded([]), false)
  assert.equal(measured().length, 0)
})

test('checkout_started uses the authoritative total, not the sum of the lines', () => {
  // ₪1000 of goods, ₪100 coupon, ₪30 delivery → ₪930 is what gets charged.
  trackOpenAiCheckoutStarted([{ catalogId: 'sku-black', price: 500, quantity: 2 }], {
    value: 930,
  })

  const [event] = measured()
  assert.equal(event.name, 'checkout_started')
  assert.equal(event.data.amount, 93000)
  assert.notEqual(event.data.amount, 100000)
  assert.equal(event.data.contents[0].amount, 50000)
})

test('order_created passes a deterministic event_id in the FOURTH argument', () => {
  trackOpenAiOrderCreated('SO-02481', [{ catalogId: 'sku-black', price: 449.9, quantity: 1 }], {
    value: 479.9,
  })

  const [call] = calls.filter(c => c[0] === 'measure')
  assert.equal(call[0], 'measure')
  assert.equal(call[1], 'order_created')
  assert.deepEqual(call[3], { event_id: 'SO-02481' })

  // Derived from the order id alone, so a refresh in another browser, or a
  // later server-side report, collapses into the first arrival.
  assert.equal(buildOpenAiOrderEventId('SO-02481'), 'SO-02481')
})

test('order_created amount is the confirmed order total, delivery included', () => {
  trackOpenAiOrderCreated('SO-1', [{ catalogId: 'sku-black', price: 449.9, quantity: 1 }], {
    value: 479.9,
  })

  const [event] = measured()
  // 44990 of goods + 3000 delivery. Deliberately not the sum of contents[].
  assert.equal(event.data.amount, 47990)
  assert.equal(event.data.currency, 'ILS')
})

test('distinct actions get distinct event ids', () => {
  trackOpenAiItemsAdded([{ catalogId: 'a', price: 10, quantity: 1 }])
  trackOpenAiCheckoutStarted([{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })
  trackOpenAiOrderCreated('SO-7', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })

  const events = measured()
  assert.equal(events[0].options, undefined)
  assert.equal(events[1].options, undefined)
  assert.deepEqual(events[2].options, { event_id: 'SO-7' })
})

test('registration_completed is a customer_action with no money on it', () => {
  assert.equal(trackOpenAiRegistrationCompleted(), true)

  const [event] = measured()
  assert.equal(event.name, 'registration_completed')
  assert.deepEqual(event.data, { type: 'customer_action' })
  assert.equal(event.options, undefined)
})

test('page_viewed carries the route as a page, with no amount or currency', () => {
  trackOpenAiPageViewed('/he/product/0000-0000/black', 'Leather boot | SAKO OR')

  const [event] = measured()
  assert.equal(event.name, 'page_viewed')
  assert.equal(event.data.type, 'contents')
  assert.deepEqual(event.data.contents, [
    {
      id: '/he/product/0000-0000/black',
      content_type: 'page',
      name: 'Leather boot | SAKO OR',
    },
  ])
  assert.equal(event.data.amount, undefined)
  assert.equal(event.data.currency, undefined)
})

test('a Hebrew and an English route are distinguishable page ids', () => {
  trackOpenAiPageViewed('/he/cart')
  trackOpenAiPageViewed('/en/cart')

  const events = measured()
  assert.equal(events[0].data.contents[0].id, '/he/cart')
  assert.equal(events[1].data.contents[0].id, '/en/cart')
})

// ── Consent ──────────────────────────────────────────────────────────────────

test('consent is denied before init, so nothing is sent until it is granted', () => {
  denyOpenAiPixelConsent()
  calls = []

  // Must report NOT sent: this is what stops a purchase guard from recording an
  // order as handled while consent is holding the event back.
  assert.equal(
    trackOpenAiOrderCreated('SO-99', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 }),
    false
  )
  assert.equal(measured().length, 0)
})

test('an event held by consent is flushed, not dropped, when consent arrives', () => {
  denyOpenAiPixelConsent()
  calls = []

  trackOpenAiOrderCreated('SO-100', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })
  assert.equal(measured().length, 0)

  grantOpenAiPixelConsent()

  const events = measured()
  assert.equal(events.length, 1)
  assert.equal(events[0].name, 'order_created')
  // The dedup key survives the hold.
  assert.deepEqual(events[0].options, { event_id: 'SO-100' })
})

test('granting consent tells the SDK before replaying anything', () => {
  denyOpenAiPixelConsent()
  trackOpenAiRegistrationCompleted()
  calls = []

  grantOpenAiPixelConsent()

  assert.deepEqual(calls[0], ['consent', true])
  assert.equal(calls[1][0], 'measure')
})

test('denying consent clears anything still held', () => {
  denyOpenAiPixelConsent()
  trackOpenAiRegistrationCompleted()
  denyOpenAiPixelConsent()
  calls = []

  grantOpenAiPixelConsent()

  assert.equal(measured().length, 0)
})

test('a throwing SDK never propagates into the caller', () => {
  const win = (globalThis as any).window
  win.oaiq = () => {
    throw new Error('blocked by extension')
  }

  assert.equal(trackOpenAiRegistrationCompleted(), false)
  assert.equal(
    trackOpenAiOrderCreated('SO-boom', [{ catalogId: 'a', price: 1, quantity: 1 }], { value: 1 }),
    false
  )

  win.oaiq = oaiq
})

test('a missing SDK reports not-sent rather than throwing', () => {
  const win = (globalThis as any).window
  delete win.oaiq

  assert.equal(trackOpenAiRegistrationCompleted(), false)

  win.oaiq = oaiq
})
