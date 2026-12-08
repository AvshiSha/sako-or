'use client';

import { useEffect, useRef, useState } from 'react';
import { PaymentStatus, PaymentStatusResponse } from '../types/checkout';
import Link from 'next/link';
import { trackPurchase } from '@/lib/dataLayer';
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

interface PaymentResultProps {
  lpid: string;
  orderId?: string;
  initialStatus: PaymentStatus;
  onRetry?: () => void;
  language?: 'he' | 'en';
}

export default function PaymentResult({
  lpid,
  orderId,
  initialStatus,
  onRetry,
  language = 'he'
}: PaymentResultProps) {
  const [status, setStatus] = useState<PaymentStatus>(initialStatus);
  const [paymentData, setPaymentData] = useState<PaymentStatusResponse | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isHebrew = language === 'he';
  const hasTrackedPurchase = useRef(false);

  // Poll for payment status
  const pollPaymentStatus = async () => {
    try {
      const response = await fetch(`/api/payments/by-low-profile-id?lpid=${lpid}`);
      if (!response.ok) {
        throw new Error('Failed to fetch payment status');
      }
      
      const data: PaymentStatusResponse = await response.json().catch(() => ({}));
      setPaymentData(data);
      setStatus(data.status);
      
      // Stop polling if we have a final status
      if (data.status === 'success' || data.status === 'failed' || data.status === 'cancelled') {
        setIsPolling(false);
      }
    } catch (err) {
      console.error('Error polling payment status:', err);
      setError(err instanceof Error ? err.message : 'Unknown error');
      setIsPolling(false);
    }
  };

  useEffect(() => {
    // Start polling if status is pending
    if (initialStatus === 'pending') {
      setIsPolling(true);
      pollPaymentStatus();
      
      // Poll every 2 seconds for up to 30 seconds
      const interval = setInterval(() => {
        pollPaymentStatus();
      }, 2000);
      
      const timeout = setTimeout(() => {
        setIsPolling(false);
        clearInterval(interval);
      }, 30000);
      
      return () => {
        clearInterval(interval);
        clearTimeout(timeout);
      };
    }
  }, [lpid, initialStatus]);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      hasTrackedPurchase.current ||
      status !== 'success' ||
      !paymentData ||
      !paymentData.order
    ) {
      return;
    }

    // Shared with the /Success page: either component can report the same order, and
    // this one is reachable again after a reload. Each integration keeps its own
    // record — the OpenAI Pixel waits on measurement consent, so it is only
    // marked once its event was genuinely dispatched, and TikTok keeps a third
    // store so the three can be enabled or re-pointed independently.
    const orderNumber = paymentData.order.orderNumber;
    const alreadyReportedToMeta = hasPurchaseBeenTracked(orderNumber);
    const alreadyReportedToOpenAi = hasOpenAiOrderBeenTracked(orderNumber);
    const alreadyReportedToTikTok = hasTikTokOrderBeenTracked(orderNumber);

    if (alreadyReportedToMeta && alreadyReportedToOpenAi && alreadyReportedToTikTok) {
      hasTrackedPurchase.current = true;
      return;
    }

    try {
      const items =
        paymentData.order.orderItems?.length > 0
          ? paymentData.order.orderItems.map((item, index) => ({
              name: item.productName || 'Order Item',
              id: `${orderNumber}-${index + 1}`,
              // GA4's id here is a positional line label, which matches no
              // catalogue row; the feed id is built from the stored SKU and
              // colour instead.
              catalogId: buildCatalogFeedId(item.productSku, item.colorName),
              price: item.price,
              quantity: item.quantity,
            }))
          : [
              {
                name: 'Order',
                id: orderNumber,
                price: paymentData.order.total,
                quantity: 1,
              },
            ];

      // Reached only once `status === 'success'`, which this component polls
      // `/api/payments/by-low-profile-id` for — i.e. the order row's own
      // `paymentStatus`, not a redirect URL. `order.total` is the final
      // confirmed charge, delivery fee included and VAT already inside the
      // per-unit prices.
      if (!alreadyReportedToOpenAi) {
        const openAiSent = trackOpenAiOrderCreated(orderNumber, items, {
          currency: paymentData.order.currency || 'ILS',
          value: paymentData.order.total,
        });
        if (openAiSent) markOpenAiOrderTracked(orderNumber);
      }

      // `Purchase`, carrying the order number as both `order_id` and the
      // deterministic `event_id`. The Cardcom webhook reports the same
      // conversion server-side with that identical id and event name, so TikTok
      // collapses the pair — see lib/tiktok-purchase-report.ts.
      if (!alreadyReportedToTikTok) {
        const tikTokSent = ttqTrackPurchase(orderNumber, items, {
          currency: paymentData.order.currency || 'ILS',
          value: paymentData.order.total,
        });
        if (tikTokSent) markTikTokOrderTracked(orderNumber);
      }

      if (!alreadyReportedToMeta) {
        markPurchaseTracked(orderNumber);

        trackPurchase(orderNumber, items, {
          currency: paymentData.order.currency || 'ILS',
          value: paymentData.order.total,
          affiliation: 'Sako Online Store',
        });
      }

      hasTrackedPurchase.current = true;
    } catch (trackingError) {
      console.warn('PaymentResult purchase tracking failed:', trackingError);
    }
  }, [paymentData, status]);

  const getStatusIcon = (status: PaymentStatus) => {
    switch (status) {
      case 'success':
        return '✅';
      case 'failed':
        return '❌';
      case 'cancelled':
        return '⚠️';
      case 'pending':
        return '⏳';
      default:
        return '❓';
    }
  };

  const getStatusMessage = (status: PaymentStatus) => {
    if (isHebrew) {
      switch (status) {
        case 'success':
          return 'התשלום בוצע בהצלחה!';
        case 'failed':
          return 'התשלום נכשל';
        case 'cancelled':
          return 'התשלום בוטל';
        case 'pending':
          return 'ממתין לאישור התשלום...';
        default:
          return 'סטטוס לא ידוע';
      }
    } else {
      switch (status) {
        case 'success':
          return 'Payment Successful!';
        case 'failed':
          return 'Payment Failed';
        case 'cancelled':
          return 'Payment Cancelled';
        case 'pending':
          return 'Waiting for payment confirmation...';
        default:
          return 'Unknown status';
      }
    }
  };

  const getStatusDescription = (status: PaymentStatus) => {
    if (isHebrew) {
      switch (status) {
        case 'success':
          return 'הזמנתך התקבלה ותעובד בקרוב. תקבל אישור במייל.';
        case 'failed':
          return 'התשלום לא הצליח. אנא נסה שוב או צור קשר עם התמיכה.';
        case 'cancelled':
          return 'התשלום בוטל. תוכל לנסות שוב בכל עת.';
        case 'pending':
          return 'אנחנו ממתינים לאישור התשלום מהבנק. זה יכול לקחת כמה דקות.';
        default:
          return '';
      }
    } else {
      switch (status) {
        case 'success':
          return 'Your order has been received and will be processed soon. You will receive a confirmation email.';
        case 'failed':
          return 'Payment was not successful. Please try again or contact support.';
        case 'cancelled':
          return 'Payment was cancelled. You can try again anytime.';
        case 'pending':
          return 'We are waiting for payment confirmation from the bank. This may take a few minutes.';
        default:
          return '';
      }
    }
  };

  return (
    <div className="text-center space-y-6">
      {/* Status Icon and Message */}
      <div className="space-y-4">
        <div className="text-6xl">{getStatusIcon(status)}</div>
        <div>
          <h3 className="text-2xl font-bold text-gray-900 mb-2">
            {getStatusMessage(status)}
          </h3>
          <p className="text-gray-600">
            {getStatusDescription(status)}
          </p>
        </div>
      </div>

      {/* Loading Spinner for Pending */}
      {status === 'pending' && isPolling && (
        <div className="flex items-center justify-center space-x-2">
          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
          <span className="text-gray-600">
            {isHebrew ? 'בודק סטטוס...' : 'Checking status...'}
          </span>
        </div>
      )}

      {/* Error Message */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4">
          <p className="text-red-800 text-sm">{error}</p>
        </div>
      )}

      {/* Order Details for Success */}
      {status === 'success' && paymentData && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-6 text-left">
          <h4 className="font-semibold text-green-800 mb-4">
            {isHebrew ? 'פרטי ההזמנה' : 'Order Details'}
          </h4>
          
          <div className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-600">
                {isHebrew ? 'מספר הזמנה:' : 'Order Number:'}
              </span>
              <span className="font-medium">{paymentData.order.orderNumber}</span>
            </div>
            
            <div className="flex justify-between">
              <span className="text-gray-600">
                {isHebrew ? 'סכום:' : 'Amount:'}
              </span>
              <span className="font-medium">
                {paymentData.order.total.toFixed(2)} {paymentData.order.currency}
              </span>
            </div>
            
            {paymentData.transaction && (
              <>
                <div className="flex justify-between">
                  <span className="text-gray-600">
                    {isHebrew ? '4 ספרות אחרונות:' : 'Last 4 digits:'}
                  </span>
                  <span className="font-medium">****{paymentData.transaction.last4Digits}</span>
                </div>
                
                <div className="flex justify-between">
                  <span className="text-gray-600">
                    {isHebrew ? 'סוג כרטיס:' : 'Card Type:'}
                  </span>
                  <span className="font-medium">{paymentData.transaction.cardBrand}</span>
                </div>
              </>
            )}
            
            <div className="flex justify-between">
              <span className="text-gray-600">
                {isHebrew ? 'תאריך:' : 'Date:'}
              </span>
              <span className="font-medium">
                {new Date(paymentData.order.createdAt).toLocaleDateString(isHebrew ? 'he-IL' : 'en-US')}
              </span>
            </div>
          </div>

          {paymentData.documentUrl && (
            <div className="mt-4 pt-4 border-t border-green-200">
              <a
                href={paymentData.documentUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center text-green-700 hover:text-green-800 font-medium"
              >
                📄 {isHebrew ? 'הורד חשבונית/קבלה' : 'Download Invoice/Receipt'}
              </a>
            </div>
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-col sm:flex-row gap-3 justify-center">
        {status === 'success' && (
          <Link
            href="/"
            className="px-6 py-3 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors font-medium"
          >
            {isHebrew ? 'חזור לעמוד הבית' : 'Back to Home'}
          </Link>
        )}
        
        {(status === 'failed' || status === 'cancelled') && onRetry && (
          <button
            onClick={onRetry}
            className="px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium"
          >
            {isHebrew ? 'נסה שוב' : 'Try Again'}
          </button>
        )}
        
      </div>

      {/* Support Information */}
      <div className="text-sm text-gray-500">
        <p>
          {isHebrew 
            ? 'יש לך שאלות? צור קשר עם התמיכה שלנו'
            : 'Have questions? Contact our support'
          }
        </p>
        <p>
          {isHebrew 
            ? 'אימייל: info@sako-or.com | וואטסאפ: 050-448-7979'
            : 'Email: info@sako-or.com | WhatsApp: 050-448-7979'
          }
        </p>
      </div>
    </div>
  );
}
