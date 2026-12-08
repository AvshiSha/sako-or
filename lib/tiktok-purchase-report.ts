import 'server-only'

import * as Sentry from '@sentry/nextjs'

import { prisma } from '@/lib/prisma'
import { parsePaymentData, stringifyPaymentData } from '@/lib/orders'
import { buildCatalogFeedId } from '@/lib/catalog-feed-id'
import { normalizeIsraelPhoneInput } from '@/lib/phone'
import {
  isTikTokEventsApiConfigured,
  sendTikTokPurchaseEvent,
  type StoredTikTokAttribution,
  type TikTokSendResult,
} from '@/lib/tiktok-events-api'

/**
 * Report a confirmed order to the TikTok Events API, once.
 *
 * Called from the Cardcom webhook after the payment is confirmed and the order
 * row has been updated — which is the one moment the site knows, server-side,
 * that money actually changed hands. `/Success` and `PaymentResult` report the
 * browser-side `Purchase`; the two collapse at TikTok on
 * (pixel id, `Purchase`, order number).
 *
 * ## Idempotency
 *
 * Cardcom retries its webhook, and `check-status` can also complete an order,
 * so this can be reached more than once for one payment. Three layers stop a
 * double count:
 *
 *  1. `paymentData.tiktok.purchaseSentAt` — set only after TikTok answers
 *     `code: 0`, and checked first. A failed attempt leaves it unset so a retry
 *     can still succeed, which is the behaviour that matters most.
 *  2. The deterministic `event_id` (the bare order number) — TikTok keeps the
 *     first event for a given (pixel, event name, event_id).
 *  3. The browser event uses that same id, so the two channels collapse too.
 *
 * Never throws. The caller is a payment webhook whose other work — the invoice
 * job, the confirmation email, the cart cleanup — must not be affected by an
 * advertising pixel.
 */
export async function reportTikTokPurchase(orderNumber: string): Promise<TikTokSendResult> {
  if (!orderNumber) return { sent: false, skipped: 'no-contents' }

  // No token configured: do nothing at all, quietly. This is the state the repo
  // ships in, so it must be silent rather than an error in every webhook.
  if (!isTikTokEventsApiConfigured()) {
    return { sent: false, skipped: 'no-token' }
  }

  try {
    const order = await prisma.order.findUnique({
      where: { orderNumber },
      select: {
        orderNumber: true,
        total: true,
        currency: true,
        customerEmail: true,
        customerPhone: true,
        customerName: true,
        shippingCity: true,
        shippingZip: true,
        paymentData: true,
        orderItems: {
          select: {
            productName: true,
            productSku: true,
            colorName: true,
            price: true,
            quantity: true,
          },
        },
      },
    })

    if (!order) {
      console.warn('[TikTokEventsApi] order not found; Purchase not reported', { orderNumber })
      return { sent: false, skipped: 'no-contents' }
    }

    const paymentData = parsePaymentData(order.paymentData) || {}
    const attribution: StoredTikTokAttribution = paymentData.tiktok || {}

    if (attribution.purchaseSentAt) {
      return { sent: false, code: 0, message: 'already reported' }
    }

    // `customerName` is stored as "First Last" by create-low-profile; split on
    // the first space only, so a two-word surname stays whole.
    const nameParts = (order.customerName || '').trim().split(/\s+/)
    const firstName = nameParts.length > 0 ? nameParts[0] : undefined
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : undefined

    const result = await sendTikTokPurchaseEvent({
      orderNumber: order.orderNumber,
      // `Order.total` is the confirmed charge: subtotal less coupons, the BOGO
      // deal and redeemed points, PLUS deliveryFee. Delivery has no contents[]
      // entry of its own, which is why this is not the sum of the lines. There
      // is no tax to add — Israeli retail prices are VAT-inclusive and the
      // schema has no tax column.
      value: order.total,
      currency: order.currency || 'ILS',
      items: order.orderItems.map(item => ({
        // The feed row for the colour actually bought. `productSku` is the bare
        // base SKU and matches no catalogue row on its own.
        contentId: buildCatalogFeedId(item.productSku, item.colorName),
        name: item.productName || undefined,
        price: item.price,
        quantity: item.quantity,
      })),
      user: {
        email: order.customerEmail,
        // E.164 before hashing: the Events API normalisation only strips
        // non-digits and prepends '+', so a bare local number would hash as
        // `+0504487979` and match nobody.
        phone: normalizeIsraelPhoneInput(order.customerPhone),
        externalId: attribution.externalId,
        firstName,
        lastName,
        city: order.shippingCity,
        country: 'israel',
        zip: order.shippingZip,
        ttclid: attribution.ttclid,
        ttp: attribution.ttp,
        ip: attribution.ip,
        userAgent: attribution.userAgent,
      },
      url: attribution.url,
    })

    if (result.sent) {
      await markTikTokPurchaseReported(orderNumber, order.paymentData, attribution)
      console.info('[TikTokEventsApi] Purchase reported', {
        orderNumber,
        hasTtclid: Boolean(attribution.ttclid),
        hasTtp: Boolean(attribution.ttp),
      })
    } else {
      // Logged, not thrown: the order is already paid and must not be disturbed.
      // A retry of the webhook will try again, because purchaseSentAt is unset.
      console.warn('[TikTokEventsApi] Purchase NOT reported', {
        orderNumber,
        code: result.code,
        message: result.message,
        skipped: result.skipped,
      })
      if (!result.skipped) {
        Sentry.captureMessage('TikTok Events API Purchase rejected', {
          level: 'warning',
          extra: { orderNumber, code: result.code, message: result.message },
        })
      }
    }

    return result
  } catch (error) {
    Sentry.captureException(error, { tags: { integration: 'tiktok-events-api' } })
    console.error('[TikTokEventsApi] Purchase reporting failed:', error)
    return { sent: false, message: error instanceof Error ? error.message : 'unknown error' }
  }
}

/**
 * Stamp the order as reported.
 *
 * Re-reads nothing and merges by hand rather than going through
 * `mergePaymentData`, because only this one nested key changes and the Cardcom
 * transaction payload already in that column must survive untouched.
 */
async function markTikTokPurchaseReported(
  orderNumber: string,
  rawPaymentData: string | null,
  attribution: StoredTikTokAttribution
): Promise<void> {
  try {
    // Re-read inside the write so a concurrent webhook retry that got as far as
    // storing the Cardcom payload does not have it clobbered here.
    const current = await prisma.order.findUnique({
      where: { orderNumber },
      select: { paymentData: true },
    })

    const existing = parsePaymentData(current?.paymentData ?? rawPaymentData) || {}

    await prisma.order.update({
      where: { orderNumber },
      data: {
        paymentData: stringifyPaymentData({
          ...existing,
          tiktok: {
            ...attribution,
            ...(existing.tiktok || {}),
            purchaseSentAt: new Date().toISOString(),
          },
        }),
      },
    })
  } catch (error) {
    // The event itself was accepted, which is what matters. A lost flag means a
    // webhook retry sends a duplicate, which TikTok collapses on event_id.
    Sentry.captureException(error, { tags: { integration: 'tiktok-events-api' } })
    console.error('[TikTokEventsApi] failed to record purchaseSentAt:', error)
  }
}
