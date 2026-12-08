/**
 * Google Analytics 4 (GA4) Data Layer Utility
 * 
 * This utility provides functions for tracking e-commerce events
 * following the GA4 Enhanced Ecommerce specification.
 */
import {
  fbqTrackAddToCart,
  fbqTrackInitiateCheckout,
  fbqTrackPurchase,
  fbqTrackViewContent,
  setFacebookPixelAdvancedMatching,
} from '@/lib/facebookPixel';
import { resolveMetaExternalId } from '@/lib/metaExternalId';
import { readMetaBrowserIds } from '@/lib/metaBrowserIds';
import { buildPurchaseEventId } from '@/lib/purchase-tracking-guard';
/**
 * The OpenAI Measurement Pixel rides inside these GA4 helpers for the same
 * reason the Meta Pixel does: every add-to-cart and checkout entry point on the
 * site already funnels through here, so one hook covers all of them and a new
 * surface cannot be added that reports to GA4 and silently not to the ad
 * platforms.
 *
 * `order_created` is the exception and is NOT wired here. It needs its own
 * persistent guard, and that guard must only be marked once the event was
 * genuinely handed to the SDK — which the confirmation screens can see and this
 * function cannot, because `trackPurchase` is itself already behind Meta's
 * guard. It is called directly from `/Success` and `PaymentResult` instead.
 */
import { trackOpenAiItemsAdded, trackOpenAiCheckoutStarted } from '@/lib/openaiPixel';
/**
 * The TikTok Pixel rides inside these GA4 helpers for exactly the same reason
 * the Meta and OpenAI pixels do, and `CompletePayment` is excluded here for
 * exactly the same reason `order_created` is: it needs its own persistent
 * guard, marked only once the event was genuinely handed to the SDK, which the
 * confirmation screens can see and this function cannot. It is called directly
 * from `/Success` and `PaymentResult` instead.
 */
import {
  ttqTrackViewContent,
  ttqTrackAddToCart,
  ttqTrackInitiateCheckout,
  ttqTrackAddPaymentInfo,
} from '@/lib/tiktokPixel';

declare global {
  interface Window {
    dataLayer?: any[];
    gtag?: (...args: any[]) => void;
  }
}

// Initialize dataLayer if it doesn't exist
if (typeof window !== 'undefined') {
  window.dataLayer = window.dataLayer || [];
}

// GA4 Measurement ID (overridable in env; falls back to provided property)
const GA_MEASUREMENT_ID =
  process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID ||
  'G-1BY36XK59X';

/**
 * Format price to string with dot separator (e.g., "14.00")
 * Removes currency symbols and commas
 */
function formatPrice(price: number | string | undefined): string {
  if (price === undefined || price === null) return '0.00';
  
  const numPrice = typeof price === 'string' ? parseFloat(price.replace(/[^\d.-]/g, '')) : price;
  return numPrice.toFixed(2);
}

function toNumericPrice(price: number | string | undefined): number {
  if (price === undefined || price === null) return 0;
  return typeof price === 'string' ? parseFloat(price.replace(/[^\d.-]/g, '')) : price;
}

/**
 * Get category hierarchy from categories array
 * Supports up to 5 levels (item_category, item_category2, etc.)
 */
function getCategoryHierarchy(categories: string[]): {
  item_category?: string;
  item_category2?: string;
  item_category3?: string;
  item_category4?: string;
  item_category5?: string;
} {
  const result: any = {};
  if (categories && categories.length > 0) {
    result.item_category = categories[0];
    if (categories.length > 1) result.item_category2 = categories[1];
    if (categories.length > 2) result.item_category3 = categories[2];
    if (categories.length > 3) result.item_category4 = categories[3];
    if (categories.length > 4) result.item_category5 = categories[4];
  }
  return result;
}

/**
 * Build item object for data layer events
 */
interface ItemData {
  item_name: string;
  item_id: string;
  price: string;
  item_brand?: string;
  item_category?: string;
  item_category2?: string;
  item_category3?: string;
  item_category4?: string;
  item_category5?: string;
  item_variant?: string;
  item_list_name?: string;
  item_list_id?: string;
  index?: number;
  quantity: string;
  item_coupon?: string;
}

function buildItem(
  productName: string,
  productId: string,
  price: number | string,
  options: {
    brand?: string;
    categories?: string[];
    variant?: string;
    listName?: string;
    listId?: string;
    index?: number;
    quantity?: number;
    coupon?: string;
  } = {}
): ItemData {
  const categoryHierarchy = getCategoryHierarchy(options.categories || []);
  
  return {
    item_name: productName,
    item_id: productId,
    price: formatPrice(price),
    ...(options.brand && { item_brand: options.brand }),
    ...categoryHierarchy,
    ...(options.variant && { item_variant: options.variant }),
    ...(options.listName && { item_list_name: options.listName }),
    ...(options.listId && { item_list_id: options.listId }),
    ...(options.index !== undefined && { index: options.index }),
    quantity: String(options.quantity || 1),
    ...(options.coupon && { item_coupon: options.coupon })
  };
}

/**
 * Clear previous ecommerce data
 */
function clearEcommerce(): void {
  if (typeof window !== 'undefined' && window.dataLayer) {
    window.dataLayer.push({ ecommerce: null });
  }
}

/**
 * Push event to dataLayer
 */
function pushEvent(eventData: any): void {
  if (typeof window !== 'undefined' && window.dataLayer) {
    window.dataLayer.push(eventData);
    // Debug logging in development only
    // Conversion tracking expert can also inspect window.dataLayer directly in browser console
    if (process.env.NODE_ENV === 'development') {
      console.log('📊 DataLayer Event:', JSON.stringify(eventData, null, 2));
    }

    // If gtag is available, mirror purchase events to gtag for GA/Ads
    try {
      if (
        typeof window.gtag === 'function' &&
        eventData &&
        eventData.event === 'purchase' &&
        eventData.ecommerce
      ) {
        const ec = eventData.ecommerce || {};
        const transactionId = ec.transaction_id;
        const value = ec.value;
        const currency = ec.currency || 'ILS';

        // Send simplified purchase event to gtag
        window.gtag('event', 'purchase', {
          transaction_id: transactionId,
          value,
          currency,
          ...(GA_MEASUREMENT_ID && { send_to: GA_MEASUREMENT_ID }),
        });
      }
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.warn('gtag purchase mirror failed:', err);
      }
    }
  }
}

export type AnalyticsParams = Record<string, string | number | boolean>;

/**
 * Push a non-ecommerce event to the dataLayer.
 *
 * Ecommerce events keep their bespoke helpers below: those own the `ecommerce`
 * payload shape and the clearEcommerce() discipline that stops one event's
 * items leaking into the next. This generic is for everything else (FAQ
 * interactions, and any future content event), and lives here so it inherits
 * pushEvent's dev logging and window guards.
 */
export function trackEvent(eventName: string, params: AnalyticsParams = {}): void {
  pushEvent({ event: eventName, ...params });
}

// ============================================================================
// TRACKING FUNCTIONS
// ============================================================================

/**
 * 1. Track product list impressions (view_item_list)
 */
export function trackViewItemList(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
  }>,
  listName: string,
  listId: string,
  currency: string = 'ILS'
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item, index) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      listName,
      listId,
      index: index + 1,
      quantity: 1
    })
  );

  pushEvent({
    event: 'view_item_list',
    ecommerce: {
      currency,
      items: ecommerceItems
    }
  });
}

/**
 * 2. Track when a product is clicked from a list (select_item)
 */
export function trackSelectItem(
  itemName: string,
  itemId: string,
  price: number | string,
  options: {
    brand?: string;
    categories?: string[];
    variant?: string;
    listName?: string;
    listId?: string;
    index?: number;
    currency?: string;
  } = {}
): void {
  clearEcommerce();
  
  const item = buildItem(itemName, itemId, price, {
    brand: options.brand,
    categories: options.categories,
    variant: options.variant,
    listName: options.listName,
    listId: options.listId,
    index: options.index,
    quantity: 1
  });

  const numPrice = typeof price === 'string' ? parseFloat(price.replace(/[^\d.-]/g, '')) : price;

  pushEvent({
    event: 'select_item',
    ecommerce: {
      currency: options.currency || 'ILS',
      value: numPrice,
      items: [item]
    }
  });
}

/**
 * 3. Track product page view (view_item) - MUST IMPLEMENT
 */
export function trackViewItem(
  itemName: string,
  itemId: string,
  price: number | string,
  options: {
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
    currency?: string;
    /** Product-feed item id — see trackAddToCart. */
    catalogId?: string;
  } = {}
): void {
  clearEcommerce();

  const item = buildItem(itemName, itemId, price, {
    brand: options.brand,
    categories: options.categories,
    variant: options.variant,
    quantity: options.quantity || 1
  });

  const numPrice = typeof price === 'string' ? parseFloat(price.replace(/[^\d.-]/g, '')) : price;

  pushEvent({
    event: 'view_item',
    ecommerce: {
      currency: options.currency || 'ILS',
      value: numPrice,
      items: [item]
    }
  });

  fbqTrackViewContent(
    {
      id: itemId,
      quantity: options.quantity || 1,
      item_price: numPrice,
      brand: options.brand,
      item_variant: options.variant,
    },
    { currency: options.currency, value: numPrice }
  );

  ttqTrackViewContent(
    {
      id: itemId,
      catalogId: options.catalogId,
      name: itemName,
      price: numPrice,
      quantity: options.quantity || 1,
    },
    { currency: options.currency, value: numPrice }
  );
}

/**
 * 4. Track when product is added to cart (add_to_cart) - MUST IMPLEMENT
 */
export function trackAddToCart(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
    listName?: string;
    listId?: string;
    index?: number;
    /**
     * The product-feed item id (`lib/catalog-feed-id.ts`), for the ad platforms
     * whose payload has to match a catalogue row. Separate from `id` because
     * `id` is this surface's historical GA4 `item_id`, and those differ per
     * surface — see the note in lib/catalog-feed-id.ts. Falls back to `id`.
     */
    catalogId?: string;
  }>,
  currency: string = 'ILS'
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item, index) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      listName: item.listName,
      listId: item.listId,
      index: item.index !== undefined ? item.index : index + 1,
      quantity: item.quantity || 1
    })
  );

  const totalValue = ecommerceItems.reduce((sum, item) => {
    return sum + (parseFloat(item.price) * parseFloat(item.quantity));
  }, 0);

  pushEvent({
    event: 'add_to_cart',
    ecommerce: {
      currency,
      value: totalValue,
      items: ecommerceItems
    }
  });

  fbqTrackAddToCart(
    items.map((item) => ({
      id: item.id,
      quantity: item.quantity || 1,
      item_price: toNumericPrice(item.price),
      brand: item.brand,
      item_variant: item.variant,
    })),
    { currency, value: totalValue }
  );

  // `items_added` — only the lines just added, with their quantities, never the
  // whole cart. Every caller of this function passes exactly the new line(s),
  // which is what makes that true without filtering here.
  trackOpenAiItemsAdded(
    items.map((item) => ({
      id: item.id,
      catalogId: item.catalogId,
      name: item.name,
      price: toNumericPrice(item.price),
      quantity: item.quantity || 1,
    })),
    { currency, value: totalValue }
  );

  // Same contract as `items_added` above: the newly added line(s) only, so
  // `value` is the worth of this one add rather than of the whole cart.
  ttqTrackAddToCart(
    items.map((item) => ({
      id: item.id,
      catalogId: item.catalogId,
      name: item.name,
      price: toNumericPrice(item.price),
      quantity: item.quantity || 1,
    })),
    { currency, value: totalValue }
  );
}

/**
 * 5. Track cart page view (view_cart)
 */
export function trackViewCart(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
  }>,
  currency: string = 'ILS'
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      quantity: item.quantity || 1
    })
  );

  const totalValue = ecommerceItems.reduce((sum, item) => {
    return sum + (parseFloat(item.price) * parseFloat(item.quantity));
  }, 0);

  pushEvent({
    event: 'view_cart',
    ecommerce: {
      currency,
      value: totalValue,
      items: ecommerceItems
    }
  });
}

/**
 * 6. Track checkout started (begin_checkout) - MUST IMPLEMENT
 */
export function trackBeginCheckout(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
    /** Product-feed item id — see trackAddToCart. */
    catalogId?: string;
  }>,
  currency: string = 'ILS',
  options: {
    /**
     * The authoritative total for this checkout attempt, in shekels — what the
     * shopper is about to be charged, after coupons, the BOGO deal and
     * redeemed points, plus the delivery fee. GA4's `begin_checkout` has always
     * reported the bare sum of the lines and keeps doing so; this is passed
     * through to the OpenAI Pixel, whose event-level `amount` is documented as
     * the value of the whole action.
     */
    value?: number;
  } = {}
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      quantity: item.quantity || 1
    })
  );

  const totalValue = ecommerceItems.reduce((sum, item) => {
    return sum + (parseFloat(item.price) * parseFloat(item.quantity));
  }, 0);

  pushEvent({
    event: 'begin_checkout',
    ecommerce: {
      currency,
      value: totalValue,
      items: ecommerceItems
    }
  });

  fbqTrackInitiateCheckout(
    items.map((item) => ({
      id: item.id,
      quantity: item.quantity || 1,
      item_price: toNumericPrice(item.price),
      brand: item.brand,
      item_variant: item.variant,
    })),
    {
      currency,
      value: totalValue,
      num_items: items.reduce((sum, item) => sum + (item.quantity || 1), 0),
    }
  );

  trackOpenAiCheckoutStarted(
    items.map((item) => ({
      id: item.id,
      catalogId: item.catalogId,
      name: item.name,
      price: toNumericPrice(item.price),
      quantity: item.quantity || 1,
    })),
    { currency, value: options.value ?? totalValue }
  );

  // Like the OpenAI Pixel, this takes the authoritative checkout total when the
  // caller passed one rather than the bare sum of the lines, so `value` is what
  // the shopper is about to be charged.
  ttqTrackInitiateCheckout(
    items.map((item) => ({
      id: item.id,
      catalogId: item.catalogId,
      name: item.name,
      price: toNumericPrice(item.price),
      quantity: item.quantity || 1,
    })),
    { currency, value: options.value ?? totalValue }
  );
}

/**
 * 7. Track shipping info entered (add_shipping_info)
 */
export function trackAddShippingInfo(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
  }>,
  shippingTier: string,
  currency: string = 'ILS'
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      quantity: item.quantity || 1
    })
  );

  const totalValue = ecommerceItems.reduce((sum, item) => {
    return sum + (parseFloat(item.price) * parseFloat(item.quantity));
  }, 0);

  pushEvent({
    event: 'add_shipping_info',
    ecommerce: {
      currency,
      value: totalValue,
      shipping_tier: shippingTier,
      items: ecommerceItems
    }
  });
}

/**
 * 8. Track payment info entered (add_payment_info)
 */
export function trackAddPaymentInfo(
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
    /** Product-feed item id — see trackAddToCart. */
    catalogId?: string;
  }>,
  paymentType: string,
  currency: string = 'ILS',
  options: {
    /**
     * The authoritative total for this checkout attempt, in shekels, as
     * `trackBeginCheckout` takes it. GA4's `add_payment_info` keeps reporting
     * the bare sum of the lines; this is passed through to the TikTok Pixel,
     * whose event-level `value` is the value of the whole action.
     */
    value?: number;
  } = {}
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      quantity: item.quantity || 1
    })
  );

  const totalValue = ecommerceItems.reduce((sum, item) => {
    return sum + (parseFloat(item.price) * parseFloat(item.quantity));
  }, 0);

  pushEvent({
    event: 'add_payment_info',
    ecommerce: {
      currency,
      value: totalValue,
      payment_type: paymentType,
      items: ecommerceItems
    }
  });

  ttqTrackAddPaymentInfo(
    items.map((item) => ({
      id: item.id,
      catalogId: item.catalogId,
      name: item.name,
      price: toNumericPrice(item.price),
      quantity: item.quantity || 1,
    })),
    { currency, value: options.value ?? totalValue }
  );
}

/**
 * 9. Track successful purchase (purchase) - MUST IMPLEMENT
 */
export interface PurchaseUserProperties {
  customer_email?: string;
  user_id?: string;
  customer_first_name?: string;
  customer_last_name?: string;
  customer_phone?: string;
  customer_city?: string;
  customer_zip?: string;
  customer_address_1?: string;
  customer_address_2?: string;
  customer_country?: string;
  customer_province?: string;
}

export function trackPurchase(
  transactionId: string,
  items: Array<{
    name: string;
    id: string;
    price: number | string;
    brand?: string;
    categories?: string[];
    variant?: string;
    quantity?: number;
    coupon?: string;
    /**
     * Accepted but unused here: GA4 and Meta keep reporting `id`. It is in the
     * type so a confirmation screen can build ONE item array and hand the same
     * objects to this function and to `trackOpenAiOrderCreated`, which does
     * read it.
     */
    catalogId?: string;
  }>,
  options: {
    currency?: string;
    value?: number;
    tax?: number;
    shipping?: number;
    affiliation?: string;
    coupon?: string;
    userProperties?: PurchaseUserProperties;
    /** Firebase uid of the buyer, when signed in. Guests fall back to the persisted guest id. */
    externalId?: string | null;
  } = {}
): void {
  clearEcommerce();
  
  const ecommerceItems = items.map((item) => 
    buildItem(item.name, item.id, item.price, {
      brand: item.brand,
      categories: item.categories,
      variant: item.variant,
      quantity: item.quantity || 1,
      coupon: item.coupon
    })
  );

  // Calculate total value if not provided
  const totalValue = options.value !== undefined 
    ? options.value 
    : ecommerceItems.reduce((sum, item) => {
        return sum + (parseFloat(item.price) * parseFloat(item.quantity));
      }, 0) + (options.tax || 0) + (options.shipping || 0);

  const externalId = resolveMetaExternalId(options.externalId ?? options.userProperties?.user_id);
  const purchaseEventId = buildPurchaseEventId(transactionId);
  const browserIds = readMetaBrowserIds();

  const eventData: any = {
    event: 'purchase',
    // Identifiers for the server-side (Stape) Conversions API tag. The browser pixel
    // does not need them — fbevents.js reads _fbp/_fbc itself and gets external_id from
    // fbq('init') — but a server tag can only use what the event payload carries, which
    // is why Purchase was reaching Meta server-side without fbp or external_id.
    //
    // `event_id` must be mapped to the Meta tag's Event ID in the server container for
    // dedup against the browser pixel's eventID, which is this same value.
    event_id: purchaseEventId,
    user_data: {
      external_id: externalId,
      ...browserIds,
    },
    ecommerce: {
      currency: options.currency || 'ILS',
      value: totalValue,
      transaction_id: transactionId,
      ...(options.tax !== undefined && { tax: formatPrice(options.tax) }),
      ...(options.shipping !== undefined && { shipping: formatPrice(options.shipping) }),
      ...(options.affiliation && { affiliation: options.affiliation }),
      ...(options.coupon && { coupon: options.coupon }),
      items: ecommerceItems
    }
  };

  // Add user properties if provided
  if (options.userProperties && Object.keys(options.userProperties).length > 0) {
    eventData.user_properties = options.userProperties;
  }

  if (typeof window !== 'undefined') {
    // Lightweight debug signal to verify purchase event firing
    // Includes transaction id and item count, but avoids logging full payload to keep PII minimal.
    console.info('[trackPurchase] firing purchase event', {
      transactionId,
      items: ecommerceItems.length,
      currency: eventData.ecommerce.currency,
      value: eventData.ecommerce.value,
    });
  }

  pushEvent(eventData);

  // Always register advanced matching before the Purchase fires, even with no customer
  // fields to add: this is what carries external_id, which Meta reported as missing and
  // which the pixel had no way to express at all.
  setFacebookPixelAdvancedMatching({
    ...(options.userProperties
      ? {
          email: options.userProperties.customer_email,
          phone: options.userProperties.customer_phone,
          firstName: options.userProperties.customer_first_name,
          lastName: options.userProperties.customer_last_name,
          city: options.userProperties.customer_city,
          zip: options.userProperties.customer_zip,
          country: options.userProperties.customer_country,
          state: options.userProperties.customer_province,
        }
      : {}),
    externalId: externalId,
  });

  fbqTrackPurchase(
    items.map((item) => ({
      id: item.id,
      quantity: item.quantity || 1,
      item_price: toNumericPrice(item.price),
      brand: item.brand,
      item_variant: item.variant,
    })),
    {
      currency: eventData.ecommerce.currency,
      value: eventData.ecommerce.value,
      // Same value as the dataLayer `event_id` above, so the browser pixel and the
      // server-side report of this purchase collapse into one Purchase at Meta.
      eventId: purchaseEventId,
    }
  );
}

