import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

/**
 * The Events API payload, pinned field by field.
 *
 * These tests exist because this is the half of the TikTok integration with no
 * feedback loop. The browser pixel shows up in the TikTok Pixel Helper
 * immediately; a server event with a misnamed field is accepted, counted as
 * delivered, and simply never matches a user — and the names are genuinely
 * confusable:
 *
 *   - Events Manager's own "Events API Configuration" screen says
 *     `phone_number` and `callback`; the v1.3 wire format wants `user.phone`
 *     and `user.ttclid`.
 *   - `email`, `phone` and `external_id` are ARRAYS of hex digests, not strings.
 *   - `event_time` is Unix SECONDS; `Date.getTime()` gives milliseconds.
 *   - city/state/country are sent PLAIN while names and zip are hashed.
 *   - the browser SDK hashes for us, the Events API does not.
 *
 * Each of those is one assertion below, so a "tidy-up" that breaks one fails
 * here rather than silently costing conversions.
 */

// Set before importing: the module reads the token and test code from env, and
// the pixel id from lib/tiktok-pixel-config.
process.env.TIKTOK_EVENTS_API_ACCESS_TOKEN = 'test-token'
process.env.NEXT_PUBLIC_TIKTOK_PIXEL_ID = 'DCC0RJRC77U0FGNK2I9G'
delete process.env.TIKTOK_EVENTS_API_TEST_EVENT_CODE

declare const require: (id: string) => any

const {
  buildTikTokPurchasePayload,
  hashTikTokEmail,
  hashTikTokPhone,
  hashTikTokExternalId,
  readTikTokRequestContext,
  buildTikTokOrderAttribution,
  isTikTokEventsApiConfigured,
  sendTikTokPurchaseEvent,
  TIKTOK_SERVER_EVENT_NAME,
} = require('./tiktok-events-api') as typeof import('./tiktok-events-api')

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

/** A complete, realistic input: one ₪449.90 pair plus the ₪30 delivery fee. */
function sampleInput(overrides: Record<string, any> = {}) {
  return {
    orderNumber: 'SO-02481',
    value: 479.9,
    currency: 'ILS',
    items: [
      { contentId: '0000-0000-black', name: 'Leather boot', price: 449.9, quantity: 1 },
    ],
    eventTime: new Date('2026-12-08T12:00:00.000Z'),
    user: {
      email: 'Dana@Example.COM',
      phone: '+972504487979',
      externalId: 'FirebaseUid123',
      firstName: 'Dana',
      lastName: 'Levi',
      city: 'Tel Aviv',
      country: 'israel',
      zip: '6100001',
      ttclid: 'ttclid-abc',
      ttp: 'ttp-xyz',
      ip: '2.55.1.1',
      userAgent: 'Mozilla/5.0',
    },
    url: 'https://sako-or.com/he/checkout',
    ...overrides,
  }
}

// ── Envelope ─────────────────────────────────────────────────────────────────

test('the envelope names the web source and this pixel', () => {
  const payload = buildTikTokPurchasePayload(sampleInput())

  assert.equal(payload.event_source, 'web')
  assert.equal(payload.event_source_id, 'DCC0RJRC77U0FGNK2I9G')
  assert.equal(payload.data.length, 1)
})

test('the event name is the literal the browser pixel also sends', () => {
  // Not the CompletePayment alias. TikTok dedupes on
  // (pixel, event name, event_id) and does not document whether the name is
  // compared before or after alias resolution.
  assert.equal(TIKTOK_SERVER_EVENT_NAME, 'Purchase')
  assert.equal(buildTikTokPurchasePayload(sampleInput()).data[0].event, 'Purchase')
})

test('event_time is Unix SECONDS, not milliseconds', () => {
  const payload = buildTikTokPurchasePayload(sampleInput())
  const event = payload.data[0]

  assert.equal(event.event_time, 1796731200)
  // The millisecond value, which is what getTime() returns unguarded.
  assert.notEqual(event.event_time, 1796731200000)
  // Sanity: it must be a 10-digit second-precision stamp.
  assert.equal(String(event.event_time).length, 10)
})

test('event_id is the bare order number, matching the browser and Meta', () => {
  const event = buildTikTokPurchasePayload(sampleInput()).data[0]
  assert.equal(event.event_id, 'SO-02481')
  assert.equal(event.properties.order_id, 'SO-02481')
})

test('test_event_code is omitted unless configured', () => {
  assert.equal(buildTikTokPurchasePayload(sampleInput()).test_event_code, undefined)

  process.env.TIKTOK_EVENTS_API_TEST_EVENT_CODE = 'TEST12345'
  try {
    assert.equal(buildTikTokPurchasePayload(sampleInput()).test_event_code, 'TEST12345')
  } finally {
    delete process.env.TIKTOK_EVENTS_API_TEST_EVENT_CODE
  }
})

// ── user: hashing and names ──────────────────────────────────────────────────

test('email, phone and external_id are ARRAYS of sha256 hex', () => {
  const user = buildTikTokPurchasePayload(sampleInput()).data[0].user

  assert.ok(Array.isArray(user.email), 'email must be an array')
  assert.ok(Array.isArray(user.phone), 'phone must be an array')
  assert.ok(Array.isArray(user.external_id), 'external_id must be an array')

  for (const digest of [user.email![0], user.phone![0], user.external_id![0]]) {
    assert.match(digest, /^[a-f0-9]{64}$/)
  }
})

test('the phone field is `phone`, not the portal label `phone_number`', () => {
  const user = buildTikTokPurchasePayload(sampleInput()).data[0].user as Record<string, unknown>

  assert.ok('phone' in user)
  assert.equal(user.phone_number, undefined)
})

test('the click id field is `ttclid`, not the portal label `callback`', () => {
  const user = buildTikTokPurchasePayload(sampleInput()).data[0].user as Record<string, unknown>

  assert.equal(user.ttclid, 'ttclid-abc')
  assert.equal(user.callback, undefined)
})

test('email hashes lowercase — the SDK does this for the browser, we must here', () => {
  assert.equal(hashTikTokEmail('Dana@Example.COM'), sha256('dana@example.com'))
  assert.equal(hashTikTokEmail('  dana@example.com  '), sha256('dana@example.com'))
  assert.equal(hashTikTokEmail(''), undefined)
  assert.equal(hashTikTokEmail(null), undefined)
})

test('phone hashes "+" followed by digits only', () => {
  assert.equal(hashTikTokPhone('+972504487979'), sha256('+972504487979'))
  // Punctuation is stripped before hashing, so these must agree.
  assert.equal(hashTikTokPhone('+972 50-448-7979'), hashTikTokPhone('+972504487979'))
  assert.equal(hashTikTokPhone('not a phone'), undefined)
})

test('external_id hashes lowercase, agreeing with the browser identify', () => {
  // buildTikTokIdentifyPayload lower-cases the browser copy for exactly this.
  assert.equal(hashTikTokExternalId('FirebaseUid123'), sha256('firebaseuid123'))
  assert.equal(hashTikTokExternalId('firebaseuid123'), sha256('firebaseuid123'))
})

test('an already-hashed identifier is not hashed twice', () => {
  const digest = sha256('dana@example.com')
  assert.equal(hashTikTokEmail(digest), digest)
  assert.equal(hashTikTokExternalId(digest), digest)
  assert.notEqual(hashTikTokEmail(digest), sha256(digest))
})

test('names and zip are hashed; city, state and country are PLAIN', () => {
  const user = buildTikTokPurchasePayload(sampleInput()).data[0].user

  // Whitespace removed, lower-cased, then hashed.
  assert.equal(user.first_name, sha256('dana'))
  assert.equal(user.last_name, sha256('levi'))
  assert.equal(user.zip_code, sha256('6100001'))

  // Not hashed — non-alphanumerics stripped and lower-cased only. This
  // asymmetry is TikTok's; "fixing" it to hash these breaks matching.
  assert.equal(user.city, 'telaviv')
  assert.equal(user.country, 'israel')
})

test('absent identifiers are omitted rather than sent empty', () => {
  const payload = buildTikTokPurchasePayload(
    sampleInput({ user: { email: null, phone: undefined, externalId: '' }, url: null })
  )
  const event = payload.data[0]

  assert.deepEqual(event.user, {})
  assert.equal(event.page, undefined)
})

// ── properties ───────────────────────────────────────────────────────────────

test('value is the confirmed total including delivery, not the line sum', () => {
  const properties = buildTikTokPurchasePayload(sampleInput()).data[0].properties

  assert.equal(properties.value, 479.9)
  assert.equal(properties.currency, 'ILS')
  // The single line is 449.90; delivery has no contents[] entry of its own.
  assert.notEqual(properties.value, 449.9)
})

test('value stays in shekels — TikTok is not minor units', () => {
  const properties = buildTikTokPurchasePayload(sampleInput()).data[0].properties
  assert.notEqual(properties.value, 47990)
})

test('value rounds away float noise from discount arithmetic', () => {
  const properties = buildTikTokPurchasePayload(
    sampleInput({ value: 479.89999999999998 })
  ).data[0].properties
  assert.equal(properties.value, 479.9)
})

test('contents entries use content_id and a per-unit price', () => {
  const properties = buildTikTokPurchasePayload(
    sampleInput({
      items: [{ contentId: 'sku-black', name: 'Boot', price: 500, quantity: 2 }],
    })
  ).data[0].properties

  assert.deepEqual(properties.contents, [
    { content_id: 'sku-black', content_type: 'product', content_name: 'Boot', quantity: 2, price: 500 },
  ])
  assert.equal(properties.content_type, 'product')
})

test('contents drops lines with no catalogue id', () => {
  // buildCatalogFeedId returns undefined without a SKU, and the SDK rejects a
  // contents array in which any entry lacks a content_id.
  const properties = buildTikTokPurchasePayload(
    sampleInput({
      items: [
        { contentId: 'keep-me', price: 10, quantity: 1 },
        { contentId: undefined, price: 20, quantity: 1 },
      ],
    })
  ).data[0].properties

  assert.equal(properties.contents.length, 1)
  assert.equal(properties.contents[0].content_id, 'keep-me')
})

test('quantity defaults to 1 and is a positive integer', () => {
  const properties = buildTikTokPurchasePayload(
    sampleInput({ items: [{ contentId: 'a', price: 1 }, { contentId: 'b', price: 1, quantity: 0 }] })
  ).data[0].properties

  assert.equal(properties.contents[0].quantity, 1)
  assert.equal(properties.contents[1].quantity, 1)
})

test('page.url carries the page the shopper paid from', () => {
  const event = buildTikTokPurchasePayload(sampleInput()).data[0]
  assert.deepEqual(event.page, { url: 'https://sako-or.com/he/checkout' })
})

test('limited_data_use is sent explicitly as false', () => {
  assert.equal(buildTikTokPurchasePayload(sampleInput()).data[0].limited_data_use, false)
})

// ── Request context ──────────────────────────────────────────────────────────

test('the client IP is the first entry of x-forwarded-for', () => {
  const headers = new Headers({
    'x-forwarded-for': '2.55.1.1, 10.0.0.1, 172.16.0.1',
    'user-agent': 'Mozilla/5.0',
  })
  assert.deepEqual(readTikTokRequestContext(headers), {
    ip: '2.55.1.1',
    userAgent: 'Mozilla/5.0',
  })
})

test('x-real-ip is the fallback, and missing headers yield undefined', () => {
  assert.equal(readTikTokRequestContext(new Headers({ 'x-real-ip': '9.9.9.9' })).ip, '9.9.9.9')
  assert.deepEqual(readTikTokRequestContext(new Headers()), {
    ip: undefined,
    userAgent: undefined,
  })
})

test('stored attribution combines browser signals with request context', () => {
  const stored = buildTikTokOrderAttribution(
    { ttclid: 'abc', ttp: 'xyz', externalId: 'uid-1', url: 'https://sako-or.com/he/checkout' },
    new Headers({ 'x-forwarded-for': '2.55.1.1', 'user-agent': 'UA' })
  )

  assert.deepEqual(stored, {
    ttclid: 'abc',
    ttp: 'xyz',
    externalId: 'uid-1',
    url: 'https://sako-or.com/he/checkout',
    ip: '2.55.1.1',
    userAgent: 'UA',
  })
})

test('stored attribution strips control characters and caps length', () => {
  const stored = buildTikTokOrderAttribution(
    { ttclid: `abc\u0000\ndef`, externalId: 'x'.repeat(500) },
    new Headers()
  )

  assert.equal(stored?.ttclid, 'abcdef')
  assert.equal(stored?.externalId?.length, 128)
})

test('stored attribution is undefined when there is nothing to keep', () => {
  assert.equal(buildTikTokOrderAttribution(undefined, new Headers()), undefined)
  assert.equal(buildTikTokOrderAttribution({}, new Headers()), undefined)
})

// ── Send ─────────────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  process.env.TIKTOK_EVENTS_API_ACCESS_TOKEN = 'test-token'
})

beforeEach(() => {
  process.env.TIKTOK_EVENTS_API_ACCESS_TOKEN = 'test-token'
})

test('the token travels in the Access-Token header, not Authorization', () => {
  let seen: { url?: string; init?: any } = {}
  globalThis.fetch = (async (url: any, init: any) => {
    seen = { url: String(url), init }
    return { ok: true, json: async () => ({ code: 0, message: 'OK' }) } as any
  }) as any

  return sendTikTokPurchaseEvent(sampleInput()).then(result => {
    assert.equal(result.sent, true)
    assert.equal(result.code, 0)
    assert.equal(seen.url, 'https://business-api.tiktok.com/open_api/v1.3/event/track/')
    assert.equal(seen.init.method, 'POST')
    assert.equal(seen.init.headers['Access-Token'], 'test-token')
    assert.equal(seen.init.headers.Authorization, undefined)
    // And the body is the payload we build, not something re-shaped on the way.
    assert.equal(JSON.parse(seen.init.body).data[0].event, 'Purchase')
  })
})

test('a non-zero code in a 200 response counts as NOT sent', () => {
  // TikTok reports payload rejections this way rather than with an HTTP status,
  // so treating response.ok as success would mark failures as delivered.
  globalThis.fetch = (async () =>
    ({ ok: true, json: async () => ({ code: 40001, message: 'param error' }) }) as any) as any

  return sendTikTokPurchaseEvent(sampleInput()).then(result => {
    assert.equal(result.sent, false)
    assert.equal(result.code, 40001)
    assert.equal(result.message, 'param error')
  })
})

test('a network failure is returned, never thrown into the webhook', () => {
  globalThis.fetch = (async () => {
    throw new Error('ECONNRESET')
  }) as any

  return sendTikTokPurchaseEvent(sampleInput()).then(result => {
    assert.equal(result.sent, false)
    assert.equal(result.message, 'ECONNRESET')
  })
})

test('with no token nothing is attempted at all', () => {
  delete process.env.TIKTOK_EVENTS_API_ACCESS_TOKEN
  let called = false
  globalThis.fetch = (async () => {
    called = true
    return { ok: true, json: async () => ({ code: 0 }) } as any
  }) as any

  assert.equal(isTikTokEventsApiConfigured(), false)

  return sendTikTokPurchaseEvent(sampleInput()).then(result => {
    assert.equal(result.sent, false)
    assert.equal(result.skipped, 'no-token')
    assert.equal(called, false, 'must not call TikTok without a token')
  })
})
