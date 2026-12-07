# Browser regression tests

`tracking-regression.spec.ts`, covering two tracking defects fixed on
2026-10-08:

- **`ViewContent` fired twice per PDP view.** The analytics effect in
  `ProductColorClient` keys off the `product` / `currentVariant` objects, and
  the realtime Firestore listener replaces both with freshly built values on
  every snapshot — including the initial one, whose data is identical to the
  server-rendered props. Guarded by `lastReportedViewKeyRef`.
- **`/[lng]/product/[baseSku]` dropped the query string** when redirecting to
  the primary colour, so `fbclid` never reached the browser and `_fbc` was never
  set.

`openai-pixel.spec.ts`, covering the OpenAI Ads Measurement Pixel added on
2026-12-07 — the five events, asserted on the payloads the browser actually
hands the SDK:

- **One installation per document**, in both root layouts, with `consent` set
  before `init`.
- **The measurement tier.** The Pixel follows the Meta Pixel rather than Google
  Tag Manager: a first-ever visit is measured with the cookie notice still on
  screen, and so is a conversion on a visit where it is never acknowledged. The
  deferred tier's own mechanics (an event *held* while consent is denied, then
  flushed rather than dropped) are covered in `lib/openaiPixel.test.ts`, which
  can set consent directly instead of driving a banner on an 8-second timer.
- **`page_viewed`** once per route: once on load, once more per client-side
  navigation, not again for a rerender on the same route, and again on a
  genuine return to a route already seen.
- **`items_added`** from both live entry points (the PDP buy box and the
  quick-buy drawer), cross-checked against the GA4 payload for the same click —
  same figures, shekels on one side and integer agorot on the other. This is
  also what pins the deliberate id divergence: GA4 sends
  `${baseSku}-${colour}-${size}`, the Pixel sends the product-feed row
  `${baseSku}-${colour}`.
- **`checkout_started`** once per attempt, carrying the charged total rather
  than the sum of the lines, and not again when the address is edited.
- **`order_created`** only on a backend-confirmed payment: nothing for a
  pending order, nothing for a failed one even on `/Success?ResponseCode=0`,
  and nothing a second time after a refresh or a back navigation.
- **`oppref`** survives all three of our redirects.

`bzrcdn.openai.com` and `bzr.openai.com` are both answered locally, so a
verification run never reaches the real pixel. Because the real SDK never
loads, `window.oaiq` stays the bootstrap's queue stub and the recorder sees
every call verbatim.

A `beforeAll` warms every route the suite drives. `next start` serves a route's
first request slowly, and this suite is serial, so without it the first test to
touch each route pays the compile cost inside its own timeout — which showed up
as seven failures on a cold server that all passed on the re-run.

`order-summary-regression.spec.ts`, covering two order-summary defects fixed on
2026-10-09:

- **A points redemption applied on the cart did not reach checkout.**
  `useCartPricing` persisted coupon codes but held `pointsToUse` in plain
  `useState`, and the cart and checkout are separate route mounts — so pressing
  "Checkout" dropped the redemption, its discount and the order total, and a
  checkout refresh dropped it again. Now persisted under `cart_points`, keyed by
  uid. The spec carries a **negative control**: with the key removed by hand,
  checkout must show no redemption. Without it, a green checkout assertion would
  not distinguish a working handoff from one that never mattered.
- **Both summary fields sat exactly on the iOS 16px zoom floor.** `FIELD_BOX_TEXT`
  in `app/components/ui/input.tsx` now adds a pixel on coarse pointers; that file
  explains why 16px was not enough (`font-display: swap` plus the generated
  `ploni Fallback`'s `size-adjust: 97.13%` uses a declared 16px as 15.54px).
  The spec asserts the computed size, which is the cause — Chromium cannot
  reproduce Safari's zoom itself, so the behaviour still wants a real device.

## Signing in without a real account

The points block renders only for a signed-in user and the balance comes from
`/api/me/points`, which verifies a real Firebase token against the production
database. `order-summary-regression.spec.ts` fakes the session instead, and two
details are load-bearing:

1. **Firebase prefers IndexedDB persistence, which cannot be seeded from an init
   script** — the write is asynchronous and loses the race against the SDK's own
   read. The spec makes `indexedDB` unavailable, which drops the SDK onto
   `browserLocalPersistence`: one synchronous `localStorage` key.
2. **The persistence key is named after the API key, and the `firebase.js` at the
   repo root is a stale leftover carrying a different one.** The real key comes
   from `NEXT_PUBLIC_FIREBASE_API_KEY`, which is what the spec reads. Seeding
   under the wrong key fails silently: the record simply sits there unread, the
   page renders as a signed-out cart, and nothing in the console says why.

Also note the auth chunk is **lazy on storefront routes** — `ClientAuthProvider`
loads it on idle with a 3s timeout — so the points block arrives a beat after the
rest of the summary. Wait for it with a web-first assertion, not a fixed delay.

`/api/me/points` is never reached, no order is created and no points are spent.

## Running

```bash
npm run build
npx next start -p 3002
QA_BASE_URL=http://127.0.0.1:3002 npm run test:e2e
```

Projects: `desktop` (1440×900) and `mobile` (iPhone 13 metrics, Chromium
engine). Both are kept because the PDP renders a separate buy box per
breakpoint. First run needs the browser: `npx playwright install chromium`.

## Do not run these against `next dev`

**React does not hydrate on the Turbopack dev server under headless Chromium.**
Measured 2026-10-08, same page and browser:

| | React-keyed buttons | `window.fbq` | `dataLayer` |
|---|---|---|---|
| `next dev` | **0 of 60** | `undefined` | absent |
| `next start` | **61 of 61** | `function` | 7 entries |

The dev server's HMR socket fails (`ws://…/_next/webpack-hmr` →
`net::ERR_INVALID_HTTP_RESPONSE`) and the client runtime never takes over the
markup, so nothing behind an effect or a click runs: no pixel init, no
`ViewContent`, no size selection. Every failure looks like a product bug.
Diagnose it in one call before believing any interaction failure:

```js
Array.from(document.querySelectorAll('button'))
  .filter(b => Object.keys(b).some(k => k.startsWith('__react'))).length
```

Zero means the page is inert and the result says nothing about the product. The
query-string tests use Playwright's `request` fixture and are server-side, so
those alone are valid on dev.

## The pixel is stubbed on purpose

`connect.facebook.net/**` is answered with an empty 200 and `facebook.com/tr**`
with an empty GIF, so a test run never fires `PageView` / `ViewContent` /
`AddToCart` at the **production pixel** and pollutes live ad reporting. Events
are captured at the `fbq` boundary by a property trap installed before page
scripts run.

It is answered 200 rather than aborted because aborting sends the app into its
`scheduleFbqLoadRetry` path, and the point is to measure dispatch.

This proves the app dispatches the right event with the right payload. It cannot
prove Meta accepted it — confirm that in Events Manager → Test Events.

Nothing here writes to production data and no order is created: the cart is
localStorage plus `POST /api/cart/validate`, which only reads stock.

## Two selector traps the spec works around

1. **The buy box exists twice in the DOM** (mobile `lg:hidden`, desktop
   `hidden lg:block`, only CSS hides one), so bare role queries are strict-mode
   violations. Filter to the visible copy.
2. **A sold-out size cell's accessible name is `"42 — אזל מהמלאי"`** — the CTA's
   own out-of-stock label. An unanchored Add-to-Cart pattern therefore matches a
   *disabled size button*, and since the size grid precedes the CTA, `.first()`
   picks it and `click()` waits out the full timeout with nothing useful in the
   error. Anchor the pattern.

## admin-login.spec.ts — Turnstile keys, never the bypass

`admin-login.spec.ts` covers the admin access gates added on 2026-10-17: the
server-side page guard, the Turnstile check on `POST /api/admin/login`, and the
catalog/Drive endpoints that used to be reachable with no credential at all.

Everything in that spec runs against an ordinary build and needs no
credentials, because every case asserts a **rejection**. The signed-in happy
path is deliberately not covered: it needs a real admin password and a
solvable widget, and it cannot be stubbed — the whole point of the change is
that the credential check happens server-side against Google, so intercepting
it locally would assert nothing.

To exercise the happy path by hand, build with Cloudflare's always-pass test
keys. The widget then auto-solves and the real verifier still runs end to end:

```bash
NEXT_PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA \
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA \
npm run build && PORT=3002 npm run start
```

**Do not use `TURNSTILE_DEV_BYPASS` for QA.** It exists for `npm run dev` only,
and a bypass flag that the test suite depends on is a bypass flag that
eventually ships. It is also inert on Vercel by construction — it requires
`VERCEL` to be unset, and Vercel sets `VERCEL=1` in every environment.
