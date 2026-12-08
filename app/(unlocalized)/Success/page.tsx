'use client';

import { useEffect, useState, useRef, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import Footer from '@/app/components/Footer';
import { trackPurchase, PurchaseUserProperties } from '@/lib/dataLayer';
import { useAuth } from '@/app/contexts/AuthContext';
import { clearCartAfterPurchase } from '@/lib/cart-clear';
import { hasPurchaseBeenTracked, markPurchaseTracked } from '@/lib/purchase-tracking-guard';
import { buildCatalogFeedId } from '@/lib/catalog-feed-id';
import { trackOpenAiOrderCreated } from '@/lib/openaiPixel';
import {
  hasOpenAiOrderBeenTracked,
  markOpenAiOrderTracked,
} from '@/lib/openai-tracking-guard';
import { ttqTrackPurchase } from '@/lib/tiktokPixel';
import {
  hasTikTokOrderBeenTracked,
  markTikTokOrderTracked,
} from '@/lib/tiktok-tracking-guard';

function SuccessPageContent() {
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const [isLoading, setIsLoading] = useState(true);
  const [orderInfo, setOrderInfo] = useState<{
    orderId?: string;
    amount?: number;
    currency?: string;
  }>({});
  const hasTrackedRef = useRef(false);
  const hasClearedCartRef = useRef(false);
  const userRef = useRef(user);
  userRef.current = user;

  useEffect(() => {
    // Extract parameters from URL
    const lpid = searchParams?.get('lpid') || searchParams?.get('lowprofilecode'); // Low Profile ID
    const orderId = searchParams?.get('orderId') || searchParams?.get('ReturnValue'); // CardCom uses ReturnValue
    const amount = searchParams?.get('amount');
    const currency = searchParams?.get('currency');
    const responseCode = searchParams?.get('ResponseCode') || searchParams?.get('ResponeCode'); // CardCom response code (0 = success)
    
    // Debug: log all URL parameters
    console.log('Success page URL parameters:', {
      lpid,
      orderId,
      amount,
      currency,
      responseCode,
      allParams: Object.fromEntries(searchParams?.entries() || [])
    });

    // Send postMessage to parent if in iframe
    if (window.parent && window.parent !== window) {
      const message = {
        type: 'CARD_PAYMENT_REDIRECT',
        status: 'success' as const,
        lpid: lpid || '',
        orderId: orderId || undefined
      };
      window.parent.postMessage(message, window.location.origin);
    }

    // If ResponseCode is 0, payment was successful - verify and update status
    if (responseCode === '0' && (lpid || orderId)) {
      if (lpid) {
        verifyPaymentStatus(lpid, orderId, true); // Pass paymentSucceededFromUrl flag
      } else if (orderId) {
        verifyPaymentStatus('', orderId, true); // Pass paymentSucceededFromUrl flag
      }
    } else if (lpid) {
      // Even without ResponseCode, try to verify if we have LPID
      verifyPaymentStatus(lpid, orderId, false);
    }

    setOrderInfo({
      orderId: orderId || undefined,
      amount: amount ? parseFloat(amount) : undefined,
      currency: currency || 'ILS',
    });

    // Report Purchase only once the server confirms the payment actually succeeded.
    //
    // This used to fire as soon as `lpid || orderId` was present, and its fallback
    // branches took the value straight from the `amount` URL parameter — so a failed
    // payment landing here, or anyone opening /Success?orderId=x&amount=9999, reported
    // a Purchase with an attacker-chosen value. Values now come only from the order
    // record, and nothing is reported until paymentStatus is 'completed'.
    if (!hasTrackedRef.current && (lpid || orderId)) {
      hasTrackedRef.current = true;
      trackVerifiedPurchase(lpid, orderId).catch(err => {
        console.error('Error tracking purchase:', err);
      });
    }

    // Track Google Ads conversion event
    // TODO: Replace 'AW-CONVERSION_ID/CONVERSION_LABEL' with your actual Google Ads conversion ID and label
    // You can find this in your Google Ads account under Tools & Settings > Conversions
    if (typeof window !== 'undefined' && window.gtag) {
      window.gtag('event', 'conversion', {
        send_to: 'AW-CONVERSION_ID/CONVERSION_LABEL',
        value: amount ? parseFloat(amount) : orderInfo.amount,
        currency: currency || 'ILS',
        transaction_id: orderId || orderInfo.orderId || undefined
      });
    }

    setIsLoading(false);
  }, [searchParams]);

  /**
   * Waits for the order to reach a server-verified 'success' before reporting Purchase.
   *
   * The wait matters: `verifyPaymentStatus` runs in parallel and is what confirms the
   * transaction with CardCom (or the webhook gets there first), so on arrival the order
   * is usually still 'pending'. Giving up immediately would silently drop conversions,
   * so poll briefly and let a genuinely unconfirmed payment report nothing at all.
   */
  const trackVerifiedPurchase = async (
    lpid?: string | null,
    orderId?: string | null
  ): Promise<void> => {
    const query = lpid
      ? `lpid=${encodeURIComponent(lpid)}`
      : `orderId=${encodeURIComponent(orderId as string)}`;

    const maxAttempts = 8;
    const retryDelayMs = 2000;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let data: any = null;
      try {
        const res = await fetch(`/api/payments/by-low-profile-id?${query}`);
        data = res.ok ? await res.json() : null;
      } catch (err) {
        console.warn('[Success] purchase verification lookup failed', err);
      }

      const order = data?.order;

      // Only a completed payment is reportable; a failed/cancelled one never becomes one.
      if (data?.status === 'failed' || data?.status === 'cancelled') {
        console.info('[Success] payment not successful; Purchase not reported', {
          status: data.status,
        });
        return;
      }

      if (data?.status === 'success' && order) {
        const orderNumber = order.orderNumber || orderId;
        if (!orderNumber) return;

        // Survives reloads, unlike the in-component ref. Each integration keeps
        // its own record: Meta's is marked unconditionally just below, while the
        // OpenAI Pixel waits on measurement consent and so must only be marked
        // once its event was actually dispatched.
        const alreadyReportedToMeta = hasPurchaseBeenTracked(orderNumber);
        const alreadyReportedToOpenAi = hasOpenAiOrderBeenTracked(orderNumber);
        const alreadyReportedToTikTok = hasTikTokOrderBeenTracked(orderNumber);

        if (alreadyReportedToMeta && alreadyReportedToOpenAi && alreadyReportedToTikTok) {
          console.info('[Success] Purchase already reported for this order; skipping', {
            orderNumber,
          });
          return;
        }

        const orderItems =
          Array.isArray(order.orderItems) && order.orderItems.length > 0
            ? order.orderItems.map((item: any) => ({
                name: item.productName || 'Unknown Product',
                id: item.productSku || 'unknown',
                // The catalogue feed row for the colour actually purchased.
                // `productSku` is the bare base SKU and matches no feed row.
                catalogId: buildCatalogFeedId(item.productSku, item.colorName),
                price: item.price || 0,
                brand: undefined,
                categories: undefined,
                variant: item.size || undefined,
                quantity: item.quantity || 1,
              }))
            : [
                {
                  name: 'Order',
                  id: orderNumber,
                  price: order.total ?? 0,
                  quantity: 1,
                },
              ];

        /**
         * `order_created`, for a payment the backend has confirmed.
         *
         * Everything above this line is what makes it reportable: the status
         * came from `/api/payments/by-low-profile-id` reading `paymentStatus`
         * off the order row, not from `?ResponseCode=0` on the URL, and the
         * loop above polls rather than giving up when the customer gets back
         * before Cardcom's confirmation does. A `pending` order falls through to
         * the next attempt; `failed` and `cancelled` return without reporting.
         *
         * Amounts come from the order record only. `order.total` is the final
         * confirmed charge — subtotal less coupons, the BOGO deal and redeemed
         * points, plus `deliveryFee`. There is no tax line to add: Israeli
         * retail prices are quoted VAT-inclusive, so `Order.tax` does not
         * exist and the per-unit `OrderItem.price` values already contain it.
         * Shipping is inside `total` but has no `contents[]` entry of its own,
         * which is why the event-level amount is deliberately not the sum of
         * the lines.
         */
        if (!alreadyReportedToOpenAi) {
          const openAiSent = trackOpenAiOrderCreated(orderNumber, orderItems, {
            currency: order.currency || 'ILS',
            value: typeof order.total === 'number' ? order.total : undefined,
          });
          // Only on a real dispatch: consent may still be holding the event, in
          // which case it is flushed when the notice is acknowledged and this
          // page must not have recorded it as done in the meantime.
          if (openAiSent) markOpenAiOrderTracked(orderNumber);
        }

        /**
         * `Purchase`. Everything said above about where the amount comes
         * from applies unchanged — TikTok takes it in shekels rather than
         * agorot, which `lib/tiktokPixel.ts` handles, and gets the order number
         * as both `order_id` and the deterministic `event_id`. The Cardcom
         * webhook reports the same conversion server-side under that same name
         * and id, so TikTok collapses the pair.
         */
        if (!alreadyReportedToTikTok) {
          const tikTokSent = ttqTrackPurchase(orderNumber, orderItems, {
            currency: order.currency || 'ILS',
            value: typeof order.total === 'number' ? order.total : undefined,
          });
          if (tikTokSent) markTikTokOrderTracked(orderNumber);
        }

        if (alreadyReportedToMeta) return;

        // NOTE: /api/payments/by-low-profile-id does not return customerEmail today, so
        // this stays undefined — it was already a no-op before this change. Adding the
        // field to that response would raise Meta's email coverage, but the route is
        // unauthenticated and keyed by order number, so it needs an authenticated path
        // first rather than returning a customer's address to anyone who guesses an id.
        const userProperties: PurchaseUserProperties = {
          customer_email: order.customerEmail || undefined,
          user_id: userRef.current?.uid || undefined,
        };

        markPurchaseTracked(orderNumber);

        trackPurchase(orderNumber, orderItems, {
          // Currency and value come from the order record, never from the URL.
          currency: order.currency || 'ILS',
          value: typeof order.total === 'number' ? order.total : undefined,
          tax: typeof order.tax === 'number' ? order.tax : undefined,
          shipping: typeof order.deliveryFee === 'number' ? order.deliveryFee : undefined,
          affiliation: 'Sako Online Store',
          userProperties,
          externalId: userRef.current?.uid,
        });
        return;
      }

      if (attempt < maxAttempts - 1) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }

    console.warn('[Success] payment not confirmed in time; Purchase not reported');
  };

  const verifyPaymentStatus = async (
    lpid: string,
    orderId?: string | null,
    paymentSucceededFromUrl: boolean = false,
    retryCount: number = 0
  ) => {
    const maxRetries = 1;
    try {
      console.log('Verifying payment status:', { lpid, orderId, paymentSucceededFromUrl, retryCount });
      
      let paymentConfirmed = false;
      
      // First, get the order to find the orderNumber
      if (lpid) {
        try {
          const statusResponse = await fetch(`/api/payments/by-low-profile-id?lpid=${encodeURIComponent(lpid)}`);
          if (statusResponse.ok) {
            const statusData = await statusResponse.json();
            const orderNumber = statusData?.order?.orderNumber;
            
            if (orderNumber) {
              // Call check-status with paymentSucceeded flag (we're on Success page, so payment succeeded)
              console.log('Calling check-status for order:', orderNumber);
              const checkStatusResponse = await fetch('/api/payments/check-status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                  orderId: orderNumber,
                  paymentSucceeded: paymentSucceededFromUrl // Flag indicating payment succeeded (from Success page)
                }),
              }).catch(err => {
                console.warn('Failed to check/update payment status:', err);
                return null;
              });
              
              if (checkStatusResponse?.ok) {
                const checkStatusData = await checkStatusResponse.json().catch(() => ({}));
                // Payment is confirmed if status is completed or if we got a successful response
                paymentConfirmed = checkStatusData?.status === 'completed' || paymentSucceededFromUrl;
              }
            }
          }
        } catch (fetchError) {
          console.error('Failed to verify payment status:', fetchError);
        }
      } else if (orderId) {
        // If we have orderId directly, use it
        console.log('Calling check-status for order:', orderId);
        const checkStatusResponse = await fetch('/api/payments/check-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            orderId,
            paymentSucceeded: paymentSucceededFromUrl // Flag indicating payment succeeded (from Success page)
          }),
        }).catch(err => {
          console.warn('Failed to check/update payment status:', err);
          return null;
        });
        
        if (checkStatusResponse?.ok) {
          const checkStatusData = await checkStatusResponse.json().catch(() => ({}));
          // Payment is confirmed if status is completed or if we got a successful response
          paymentConfirmed = checkStatusData?.status === 'completed' || paymentSucceededFromUrl;
        }
      }
      
      // Clear cart after payment is confirmed (only once) - use ref to avoid stale closure
      const shouldClear = (paymentConfirmed || paymentSucceededFromUrl) && !hasClearedCartRef.current;
      if (shouldClear) {
        hasClearedCartRef.current = true;
        const uid = userRef.current?.uid;
        setTimeout(() => {
          clearCartAfterPurchase(uid);
        }, 1000);
      }
      
    } catch (error) {
      console.error('Failed to verify payment:', error);
      if (retryCount < maxRetries) {
        setTimeout(() => {
          verifyPaymentStatus(lpid, orderId, paymentSucceededFromUrl, retryCount + 1);
        }, 2000);
      }
    }
  };

  if (isLoading) {
    return (
      <div
        dir="rtl"
        className="flex min-h-screen flex-col items-center justify-center bg-surface-secondary px-[16px]"
      >
        <p className="font-ploni text-[25px] font-black leading-[25px] tracking-[-1.4px] text-text-primary">
          SAKO OR
        </p>
        <p className="mt-[30px] font-ploni text-[11px] leading-[20.8px] tracking-[1.69px] text-text-primary">
          VERIFYING PAYMENT
        </p>
        <p className="mt-[8px] font-ploni text-[13px] leading-[20.8px] text-text-primary">
          מאמתים את התשלום…
        </p>
      </div>
    );
  }

  // "תודה, מאיה." in the frame. Guest checkout has no account to read a name
  // from, so the greeting closes after "תודה" rather than printing an empty slot.
  const firstName = user?.displayName?.trim().split(/\s+/)[0] || '';
  const thanks = firstName
    ? `תודה, ${firstName}. אישור ההזמנה נשלח אלייך במייל. נעדכן אותך שוב ברגע שהחבילה תצא לדרך.`
    : 'תודה. אישור ההזמנה נשלח אלייך במייל. נעדכן אותך שוב ברגע שהחבילה תצא לדרך.';

  return (
    // dir="rtl" here rather than on the layout: this group deliberately sets no
    // direction, because it also holds the left-to-right admin panel.
    <div dir="rtl" className="flex min-h-screen flex-col bg-surface-secondary">
      {/* 438:3901 — one centred column. The frame carries the wordmark itself
          rather than the site header, because the gateway returns here outside
          the storefront shell. */}
      <main className="flex flex-1 flex-col items-center px-[16px] pt-[72px] pb-[50px]">
        <p className="font-ploni text-[25px] font-black leading-[25px] tracking-[-1.4px] text-text-primary">
          SAKO OR
        </p>

        {/* 438:3905, a 33x33 design asset. Intrinsic size preserved — not scaled
            to a utility — and inline rather than through next/image, which would
            add an optimizer round trip for 958 bytes. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/icons/sako/order-confirmed-check.svg"
          width={33}
          height={33}
          alt=""
          aria-hidden="true"
          className="mt-[105px]"
        />

        {/* The frame prints "#SO-02481". A real order number only exists once the
            gateway has handed one back, so the divider and number drop out
            together rather than leaving a bare "#". */}
        <p className="mt-[30px] mb-[20px] text-center font-ploni text-[11px] leading-[20.8px] tracking-[1.69px] text-text-primary">
          {orderInfo.orderId ? `ORDER CONFIRMED / #${orderInfo.orderId}` : 'ORDER CONFIRMED'}
        </p>

        {/* The frame specifies Ploni UltraBold; this project ships Regular,
            DemiBold, Bold and Black, so the heading takes Black (900) — the
            nearest weight we actually load rather than a synthesized one. */}
        <h1 className="pt-[13px] text-center font-ploni text-[60px] font-black leading-[50px] text-text-primary">
          ההזמנה
          <br />
          בדרך.
        </h1>

        <p className="mt-[12px] max-w-[319px] text-center font-ploni text-[13px] leading-[20.8px] text-text-primary">
          {thanks}
        </p>

        {/* Back to the Hebrew storefront: this route is unlocalized, so there is
            no [lng] to inherit and the destination has to be named. */}
        <Link
          href="/he"
          className="mt-[20px] flex h-[44px] items-end border-b border-border-default pb-[6px] font-ploni text-[11px] text-text-primary transition-opacity hover:opacity-60"
        >
          חזרה לחנות ↙
        </Link>
      </main>

      <Footer lng="he" />
    </div>
  );
}

export default function SuccessPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-surface-secondary" />}>
      <SuccessPageContent />
    </Suspense>
  );
}
