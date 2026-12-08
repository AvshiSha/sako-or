import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

/**
 * The parts of the TikTok Pixel integration that can be wrong silently:
 *
 *  - the amount unit. TikTok takes shekels where the OpenAI Pixel takes integer
 *    agorot, so a ×100 copied between the two modules would over-report every
 *    conversion by a hundredfold without failing anything;
 *  - the field names. TikTok uses `content_id` / `price`, Meta uses `id` /
 *    `item_price`, and TikTok accepts and ignores the wrong ones, so a bad
 *    payload looks like a working one;
 *  - the per-unit vs whole-action split of `price` and `value`;
 *  - `contents[]` entries with no `content_id`, which the SDK flags as invalid
 *    for the whole event rather than just that line;
 *  - the deduplication key's position: third argument, not a property;
 *  - Advanced Matching. The SDK hashes these values itself, so hashing them
 *    here as well would double-hash and silently destroy every match. These
 *    tests pin the values down as plain and normalised.
 *
 * `lib/tiktokPixel` is a client module, so a minimal browser surface is
 * installed before it is imported. The `ttq` stub records calls instead of
 * reaching the network, and is shaped like the real base code's object: an
 * array-like with the command methods hung off it, not a function.
 *
 * Debug is forced off before the import so a passing run prints nothing: the
 * helper logs every dispatch when NODE_ENV is not 'production', which it is not
 * under the test runner.
 */
process.env.NEXT_PUBLIC_TIKTOK_PIXEL_DEBUG = 'false'

type TrackCall = { event: string; properties: any; options?: any }

let trackCalls: TrackCall[] = []
let identifyCalls: any[] = []
let consentCalls: string[] = []
let throwOnTrack = false

const ttq = {
  track(event: string, properties?: unknown, options?: unknown) {
    if (throwOnTrack) throw new Error('boom')
    trackCalls.push({ event, properties, options })
  },
  identify(payload: unknown) {
    identifyCalls.push(payload)
  },
  page() {},
  grantConsent() {
    consentCalls.push('grant')
  },
  revokeConsent() {
    consentCalls.push('revoke')
  },
}

;(globalThis as any).window = { ttq, TiktokAnalyticsObject: 'ttq' }

// Loaded with require, not a static import, so the `window` stub above is
// already in place when this client module evaluates. tsx compiles this file to
// CJS, where a top-level await is unavailable — the same reason
// `openaiPixel.test.ts` and `facebookPixel-purchase.test.ts` do it this way.
declare const require: (id: string) => any

const {
  roundMoney,
  buildTikTokContents,
  buildTikTokIdentifyPayload,
  buildTikTokOrderEventId,
  identifyTikTokUser,
  resetTikTokIdentity,
  revokeTikTokPixelConsent,
  ttqTrackViewContent,
  ttqTrackAddToCart,
  ttqTrackInitiateCheckout,
  ttqTrackAddPaymentInfo,
  ttqTrackPurchase,
  ttqTrackCompleteRegistration,
} = require('./tiktokPixel') as typeof import('./tiktokPixel')

beforeEach(() => {
  trackCalls = []
  identifyCalls = []
  consentCalls = []
  throwOnTrack = false
  ;(globalThis as any).window.ttq = ttq
  resetTikTokIdentity()
})

/** The single track call recorded, asserting there was exactly one. */
function onlyTrack(): TrackCall {
  assert.equal(trackCalls.length, 1, `expected exactly one track call, got ${trackCalls.length}`)
  return trackCalls[0]
}

// ── Money ────────────────────────────────────────────────────────────────────

test('roundMoney keeps shekels as shekels — TikTok is not minor units', () => {
  assert.equal(roundMoney(449.9), 449.9)
  assert.equal(roundMoney(25.99), 25.99)
  assert.equal(roundMoney(0), 0)
  assert.equal(roundMoney('1,598.00'), 1598)
  // The agorot mistake, pinned: 449.9 must never become 44990 here.
  assert.notEqual(roundMoney(449.9), 44990)
})

test('roundMoney rounds away float noise from discount arithmetic', () => {
  // 449.9 comes out of useCartPricing as this.
  assert.equal(roundMoney(449.89999999999998), 449.9)
  assert.equal(roundMoney(0.1 + 0.2), 0.3)
})

test('roundMoney drops unusable amounts instead of emitting NaN', () => {
  assert.equal(roundMoney(undefined), undefined)
  assert.equal(roundMoney(null), undefined)
  assert.equal(roundMoney(Number.NaN), undefined)
  assert.equal(roundMoney('not a price'), undefined)
  assert.equal(roundMoney(-10), undefined)
})

// ── contents[] ───────────────────────────────────────────────────────────────

test('buildTikTokContents uses TikTok field names, not Meta or GA4 ones', () => {
  const contents = buildTikTokContents([
    { catalogId: '0000-0000-black', name: 'Leather boot', price: 449.9, quantity: 2 },
  ])

  assert.deepEqual(contents, [
    {
      content_id: '0000-0000-black',
      content_type: 'product',
      content_name: 'Leather boot',
      quantity: 2,
      // PER UNIT. The line is worth 899.8; `price` must still be 449.9.
      price: 449.9,
    },
  ])
  // Meta's / OpenAI's names must not leak in.
  assert.equal((contents[0] as any).id, undefined)
  assert.equal((contents[0] as any).item_price, undefined)
  assert.equal((contents[0] as any).amount, undefined)
})

test('buildTikTokContents prefers the catalogue feed id over the GA4 item id', () => {
  const contents = buildTikTokContents([
    { id: 'SO-02481-1', catalogId: '0000-0000-black', price: 10 },
  ])
  assert.equal(contents[0].content_id, '0000-0000-black')
})

test('buildTikTokContents falls back to the GA4 id when there is no feed id', () => {
  const contents = buildTikTokContents([{ id: 'bare-sku', price: 10 }])
  assert.equal(contents[0].content_id, 'bare-sku')
})

test('buildTikTokContents drops entries with no usable id', () => {
  // The SDK flags the whole event when any contents[] entry lacks a
  // content_id, so an unidentifiable line must not travel with the others.
  const contents = buildTikTokContents([
    { catalogId: 'keep-me', price: 10 },
    { catalogId: '   ', id: '', price: 20 },
    {},
  ])
  assert.equal(contents.length, 1)
  assert.equal(contents[0].content_id, 'keep-me')
})

test('buildTikTokContents defaults quantity to 1 and omits an unusable price', () => {
  const contents = buildTikTokContents([{ catalogId: 'a' }])
  assert.equal(contents[0].quantity, 1)
  assert.equal('price' in contents[0], false)
})

// ── Funnel events ────────────────────────────────────────────────────────────

test('ViewContent reports the product and its price', () => {
  const sent = ttqTrackViewContent({
    catalogId: '0000-0000-black',
    name: 'Leather boot',
    price: 449.9,
  })

  assert.equal(sent, true)
  const call = onlyTrack()
  assert.equal(call.event, 'ViewContent')
  assert.equal(call.properties.value, 449.9)
  assert.equal(call.properties.currency, 'ILS')
  assert.equal(call.properties.content_type, 'product')
  assert.equal(call.properties.contents[0].content_id, '0000-0000-black')
  // No event_id: a repeat view is a real second view, not a duplicate.
  assert.equal(call.options, undefined)
})

test('AddToCart values only the lines just added', () => {
  const sent = ttqTrackAddToCart([{ catalogId: 'sku-black', price: 500, quantity: 2 }], {
    currency: 'ILS',
  })

  assert.equal(sent, true)
  const call = onlyTrack()
  assert.equal(call.event, 'AddToCart')
  // 500 × 2 at the event level, 500 per unit inside contents.
  assert.equal(call.properties.value, 1000)
  assert.equal(call.properties.contents[0].price, 500)
  assert.equal(call.properties.contents[0].quantity, 2)
})

test('InitiateCheckout takes the authoritative total over the sum of the lines', () => {
  // Two ₪500 pairs with a coupon and the delivery fee: the lines sum to 1000,
  // but 850 is what the shopper is about to be charged.
  ttqTrackInitiateCheckout([{ catalogId: 'sku-black', price: 500, quantity: 2 }], {
    value: 850,
  })

  const call = onlyTrack()
  assert.equal(call.event, 'InitiateCheckout')
  assert.equal(call.properties.value, 850)
  assert.notEqual(call.properties.value, 1000)
})

test('AddPaymentInfo reports the same shape as InitiateCheckout', () => {
  ttqTrackAddPaymentInfo([{ catalogId: 'sku-black', price: 500, quantity: 1 }], { value: 530 })

  const call = onlyTrack()
  assert.equal(call.event, 'AddPaymentInfo')
  assert.equal(call.properties.value, 530)
  assert.equal(call.properties.currency, 'ILS')
})

test('every commerce event carries a currency alongside its value', () => {
  ttqTrackAddToCart([{ catalogId: 'a', price: 10, quantity: 1 }])
  ttqTrackInitiateCheckout([{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })
  ttqTrackAddPaymentInfo([{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })
  ttqTrackPurchase('SO-7', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })

  assert.equal(trackCalls.length, 4)
  for (const call of trackCalls) {
    assert.equal(call.properties.currency, 'ILS', `${call.event} lost its currency`)
    assert.equal(typeof call.properties.value, 'number')
  }
})

test('an event whose every line is unidentifiable is not sent at all', () => {
  assert.equal(ttqTrackAddToCart([{ price: 10, quantity: 1 }]), false)
  assert.equal(ttqTrackInitiateCheckout([{ price: 10 }], { value: 10 }), false)
  assert.equal(trackCalls.length, 0)
})

test('empty item arrays are not sent', () => {
  assert.equal(ttqTrackAddToCart([]), false)
  assert.equal(ttqTrackInitiateCheckout([]), false)
  assert.equal(ttqTrackAddPaymentInfo([]), false)
  assert.equal(trackCalls.length, 0)
})

// ── Purchase ─────────────────────────────────────────────────────────────────

test('Purchase reports the confirmed order total, not the line sum', () => {
  // One ₪449.90 pair plus the ₪30 delivery fee. Shipping has no contents[]
  // entry, which is exactly why value is not the sum of the lines.
  const sent = ttqTrackPurchase(
    'SO-02481',
    [{ catalogId: 'sku-black', price: 449.9, quantity: 1 }],
    { value: 479.9 }
  )

  assert.equal(sent, true)
  const call = onlyTrack()
  assert.equal(call.event, 'Purchase')
  assert.equal(call.properties.value, 479.9)
  assert.equal(call.properties.order_id, 'SO-02481')
  assert.equal(call.properties.contents[0].price, 449.9)
})

test('Purchase passes event_id in the third argument, not as a property', () => {
  ttqTrackPurchase('SO-02481', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 })

  const call = onlyTrack()
  assert.deepEqual(call.options, { event_id: 'SO-02481' })
  // In the properties it would be ignored for dedup.
  assert.equal(call.properties.event_id, undefined)
})

test('the order event id is the order number verbatim, as Meta and OpenAI use', () => {
  // A decorated value would fail to match a server-side report keyed on the
  // order number, defeating the dedup it was meant to provide.
  assert.equal(buildTikTokOrderEventId('SO-02481'), 'SO-02481')
})

test('Purchase without an order number is not sent', () => {
  assert.equal(ttqTrackPurchase('', [{ catalogId: 'a', price: 10 }], { value: 10 }), false)
  assert.equal(trackCalls.length, 0)
})

// ── CompleteRegistration ─────────────────────────────────────────────────────

test('CompleteRegistration carries no value and no currency', () => {
  assert.equal(ttqTrackCompleteRegistration(), true)

  const call = onlyTrack()
  assert.equal(call.event, 'CompleteRegistration')
  assert.equal(call.properties.value, undefined)
  assert.equal(call.properties.currency, undefined)
  // No contact details ride in an event payload; identifiers go on identify().
  assert.deepEqual(Object.keys(call.properties), [])
})

// ── Advanced Matching ────────────────────────────────────────────────────────

test('identify sends PLAIN values — the SDK hashes them itself', () => {
  const payload = buildTikTokIdentifyPayload({ email: 'Shopper@Example.COM  ' })

  // Lower-cased and trimmed, but NOT hashed. A 64-char hex digest here would
  // be double-hashed by the SDK and match nobody.
  assert.equal(payload?.email, 'shopper@example.com')
  assert.equal(payload?.email?.length, 19)
})

test('identify normalises Israeli phone numbers to E.164 with the leading plus', () => {
  // The SDK parses with libphonenumber and no default region, so the country
  // code has to be there. Meta, by contrast, wants this with the + stripped.
  assert.equal(buildTikTokIdentifyPayload({ phone: '050-448-7979' })?.phone_number, '+972504487979')
  assert.equal(buildTikTokIdentifyPayload({ phone: '+972504487979' })?.phone_number, '+972504487979')
  // The two shapes the strict normaliser rejects and checkout accepts.
  assert.equal(buildTikTokIdentifyPayload({ phone: '504487979' })?.phone_number, '+972504487979')
  assert.equal(buildTikTokIdentifyPayload({ phone: '00972504487979' })?.phone_number, '+972504487979')
})

test('identify drops an unusable phone rather than sending a bad hash input', () => {
  assert.equal(buildTikTokIdentifyPayload({ phone: 'not a phone' }), undefined)
})

test('identify uses TikTok field names', () => {
  const payload = buildTikTokIdentifyPayload({
    email: 'a@b.com',
    phone: '0504487979',
    externalId: 'FirebaseUid123',
    firstName: 'Dana',
    lastName: 'Levi',
    city: 'Tel Aviv',
    zip: '6100001',
    country: 'Israel',
  })

  assert.deepEqual(payload, {
    email: 'a@b.com',
    phone_number: '+972504487979',
    // Lower-cased, so it matches what lib/tiktok-events-api.ts hashes for the
    // same person: sha256(lowercase(uid)). Meta keeps the raw case; TikTok
    // must not, or the browser and server events describe two people.
    external_id: 'firebaseuid123',
    first_name: 'dana',
    last_name: 'levi',
    city: 'tel aviv',
    zip_code: '6100001',
    country: 'israel',
  })
})

test('identify returns undefined when there is nothing to report', () => {
  assert.equal(buildTikTokIdentifyPayload({}), undefined)
  assert.equal(buildTikTokIdentifyPayload({ email: '   ' }), undefined)
})

test('identify merges fields learned across the login → checkout flow', () => {
  identifyTikTokUser({ externalId: 'uid-1', email: 'dana@example.com' })
  identifyTikTokUser({ phone: '0504487979', city: 'Haifa' })

  assert.equal(identifyCalls.length, 2)
  // The second call still carries the email from the first.
  assert.deepEqual(identifyCalls[1], {
    email: 'dana@example.com',
    phone_number: '+972504487979',
    external_id: 'uid-1',
    city: 'haifa',
  })
})

test('a different person drops everything accumulated for the previous one', () => {
  identifyTikTokUser({ externalId: 'uid-1', email: 'dana@example.com', city: 'Haifa' })
  identifyTikTokUser({ email: 'someone-else@example.com' })

  // Dana's city must not be attached to the next shopper's conversion, and
  // her uid must not either. `external_id` is still present, backfilled from
  // the browser's persistent guest id — which is the right answer: it is this
  // browser's stable identifier, not the previous customer's account.
  assert.equal(identifyCalls[1].email, 'someone-else@example.com')
  assert.equal(identifyCalls[1].city, undefined)
  assert.notEqual(identifyCalls[1].external_id, 'uid-1')
})

test('resetTikTokIdentity stops a logged-out identity leaking into the next one', () => {
  identifyTikTokUser({ externalId: 'uid-1', email: 'dana@example.com' })
  resetTikTokIdentity()
  identifyTikTokUser({ city: 'Eilat' })

  // Only the guest id survives, for the reason above; the logged-out
  // customer's email and uid are gone.
  assert.equal(identifyCalls[1].city, 'eilat')
  assert.equal(identifyCalls[1].email, undefined)
  assert.notEqual(identifyCalls[1].external_id, 'uid-1')
})

test('an explicitly empty field clears an inherited value', () => {
  identifyTikTokUser({ externalId: 'uid-1', city: 'Haifa' })
  identifyTikTokUser({ externalId: 'uid-1', city: null })

  assert.equal(identifyCalls[1].city, undefined)
  assert.equal(identifyCalls[1].external_id, 'uid-1')
})

// ── Consent ──────────────────────────────────────────────────────────────────

test('revoking consent reaches the SDK', () => {
  assert.equal(revokeTikTokPixelConsent(), true)
  assert.deepEqual(consentCalls, ['revoke'])
})

// ── Failure modes ────────────────────────────────────────────────────────────

test('a missing pixel reports not-sent rather than throwing', () => {
  ;(globalThis as any).window.ttq = undefined

  assert.equal(ttqTrackCompleteRegistration(), false)
  assert.equal(
    ttqTrackPurchase('SO-99', [{ catalogId: 'a', price: 10, quantity: 1 }], { value: 10 }),
    false
  )
  assert.equal(identifyTikTokUser({ email: 'a@b.com' }), false)
})

test('a stub that is still only the command queue reports not-sent', () => {
  // The base code installs window.ttq as a bare array before it decorates it;
  // truthiness alone would wrongly say the pixel is ready.
  ;(globalThis as any).window.ttq = []

  assert.equal(ttqTrackCompleteRegistration(), false)
})

test('an SDK that throws does not throw into a shopper click handler', () => {
  throwOnTrack = true

  assert.equal(ttqTrackCompleteRegistration(), false)
  assert.equal(
    ttqTrackPurchase('SO-boom', [{ catalogId: 'a', price: 1, quantity: 1 }], { value: 1 }),
    false
  )
})

test('a thrown event is NOT recorded as sent, so a guard cannot mark it done', () => {
  throwOnTrack = true
  const sent = ttqTrackPurchase('SO-1', [{ catalogId: 'a', price: 1, quantity: 1 }], {
    value: 1,
  })

  // markTikTokOrderTracked is keyed on this boolean in /Success and
  // PaymentResult; a true here would lose the conversion permanently.
  assert.equal(sent, false)
})
