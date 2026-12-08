// Checkout Modal Types

export type CheckoutStep = 'IDLE' | 'INFO' | 'CREATING_LP' | 'PAYMENT';

export type PaymentStatus = 'pending' | 'success' | 'failed' | 'cancelled';

export interface PayerDetails {
  firstName: string;
  lastName: string;
  email: string;
  mobile: string;
  idNumber?: string;
}

export interface DeliveryAddress {
  city: string;
  streetName: string;
  streetNumber: string;
  floor?: string;
  apartmentNumber?: string;
  zipCode?: string;
}

export interface InvoiceDetails {
  invoiceTo: string;
  city: string;
  addressLine1: string;
  mobile: string;
  email: string;
}

export interface CheckoutFormData {
  payer: PayerDetails;
  deliveryAddress: DeliveryAddress;
  /**
   * Shipping method selected by the user.
   * - "delivery" (default): home delivery, address required
   * - "pickup": self pickup from store, address optional/ignored
   */
  shippingMethod: 'delivery' | 'pickup';
  /**
   * Pickup location when shippingMethod === 'pickup'
   * (e.g. "Rothschild 51, Rishon Lezion")
   */
  pickupLocation?: string;
  notes?: string;
}

export interface CreateLowProfileRequest {
  orderId: string;
  amount: number;
  currencyIso: number; // 1=ILS, 2=USD
  language: string;
  productName: string; // Legacy - for single product
  productSku: string; // Legacy - for single product
  quantity: number; // Legacy - for single product
  items?: Array<{ // New - for multiple cart items
    productName: string;
    productSku: string;
    quantity: number;
    price: number; // Price per unit
    color?: string;
    size?: string;
  }>;
  customer: PayerDetails;
  deliveryAddress: DeliveryAddress;
  notes?: string;
  subtotal?: number;
  discountTotal?: number;
  deliveryFee?: number;
  /**
   * Optional: automatic BOGO discount amount applied at cart level.
   * When present and > 0, coupons should not be combined with this order.
   */
  bogoDiscountAmount?: number;
  coupons?: Array<{
    code: string;
    discountAmount: number;
    discountType: 'percent_all' | 'percent_specific' | 'fixed' | 'bogo';
    stackable: boolean;
    description?: string;
  }>;
  ui?: {
    isCardOwnerPhoneRequired: boolean;
    cssUrl?: string;
  };
  advanced?: {
    jValidateType: number;
    threeDSecureState: string;
    minNumOfPayments: number;
    maxNumOfPayments: number;
  };

  /**
   * Optional: points the user wants to spend on this order.
   * If provided, backend will create a SPEND points row (-delta) linked to the order.
   * `amount` should already reflect the final total after this discount.
   */
  pointsToSpend?: number;
  /**
   * Shipping method for this payment: "delivery" or "pickup".
   * Used to relax address requirements and set document address for pickup.
   */
  shippingMethod?: 'delivery' | 'pickup';
  /**
   * Pickup location when shippingMethod === "pickup".
   */
  pickupLocation?: string;
  /**
   * Must be true — the customer explicitly checked the Terms & Conditions
   * checkbox in the checkout modal. Re-validated server-side (never trusted
   * from the client alone); the accepted version/timestamp are stamped by
   * the server, not sent by the client.
   */
  termsAccepted: boolean;
  /**
   * TikTok attribution signals read from the shopper's browser, frozen onto the
   * order so the Cardcom webhook can report a server-side `Purchase`.
   *
   * They have to travel on THIS request because it is the last one the
   * shopper's own browser makes before the gateway: the webhook is a
   * server-to-server call from Cardcom and can see none of them. See
   * `lib/tiktok-attribution.ts`.
   *
   * Advisory only — nothing about the order, the amount or the stock depends on
   * them, so a missing or junk value costs attribution quality and nothing else.
   */
  tiktok?: {
    ttclid?: string;
    ttp?: string;
    externalId?: string;
    url?: string;
  };
}

export interface CreateLowProfileResponse {
  success: boolean;
  lowProfileId: string;
  paymentUrl: string; // Changed from redirectUrl to paymentUrl to match API
  orderId: string;
  orderDbId: string;
  amount: number;
  currency: string;
  error?: string;
  /** Machine-readable error code, e.g. CART_EMPTY | ITEM_UNAVAILABLE | STOCK_INSUFFICIENT | CART_INVALID | AMOUNT_MISMATCH */
  code?: string;
}

export interface PaymentStatusResponse {
  status: PaymentStatus;
  order: {
    id: string;
    orderNumber: string;
    total: number;
    currency: string;
    status: string;
    paymentStatus: string;
    createdAt: string;
    orderItems: Array<{
      productName: string;
      /** Base SKU, as stored on OrderItem (no colour or size suffix). */
      productSku?: string | null;
      /** Colour slug for this line — the feed's colour segment. */
      colorName?: string | null;
      size?: string | null;
      quantity: number;
      price: number;
      total: number;
    }>;
  };
  transaction?: {
    id: string;
    amount: number;
    currency: string;
    last4Digits: string;
    cardBrand: string;
    status: string;
  };
  documentUrl?: string;
}

export interface PaymentResult {
  status: PaymentStatus;
  lpid: string;
  orderId?: string;
  message?: string;
}

// PostMessage types for iframe communication
export interface PaymentRedirectMessage {
  type: 'CARD_PAYMENT_REDIRECT';
  status: 'success' | 'failed' | 'cancelled';
  lpid: string;
  orderId?: string;
}

// Modal state
export interface CheckoutModalState {
  step: CheckoutStep;
  formData: CheckoutFormData;
  paymentResult?: PaymentResult;
  error?: string;
  isLoading: boolean;
}

// Validation errors
export interface ValidationErrors {
  name?: string;
  email?: string;
  phone?: string;
  idNumber?: string;
  invoiceTo?: string;
  city?: string;
  addressLine1?: string;
  mobile?: string;
  invoiceEmail?: string;
}
