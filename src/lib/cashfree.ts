import { Cashfree } from "cashfree-pg";

// Initialize Cashfree SDK
Cashfree.XClientId = process.env.CASHFREE_APP_ID || "";
Cashfree.XClientSecret = process.env.CASHFREE_SECRET_KEY || "";
Cashfree.XEnvironment =
  process.env.NODE_ENV === "production"
    ? Cashfree.Environment.PRODUCTION
    : Cashfree.Environment.SANDBOX;

export interface CreateOrderPayload {
  orderId: string;
  orderAmount: number;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  returnUrl: string;
  notifyUrl?: string;
  orderMeta?: Record<string, any>;
}

export interface OrderResponse {
  orderId: string;
  orderStatus: string;
  paymentSessionId: string;
  paymentLink?: string;
}

export interface CreateLinkPayload {
  linkId: string;
  amount: number;
  purpose: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  returnUrl: string;
  notifyUrl: string;
  notes?: Record<string, string>;
}

export interface LinkResult {
  linkId: string;
  url: string;
  /** ACTIVE | PAID | PARTIALLY_PAID | EXPIRED | CANCELLED */
  status: string;
}

export class CashfreeService {
  /**
   * Create a new payment order
   */
  static async createOrder(payload: CreateOrderPayload): Promise<OrderResponse> {
    try {
      const request = {
        order_id: payload.orderId,
        order_amount: payload.orderAmount,
        order_currency: "INR",
        customer_details: {
          customer_id: payload.orderId,
          customer_name: payload.customerName,
          customer_email: payload.customerEmail,
          customer_phone: payload.customerPhone,
        },
        order_meta: {
          return_url: payload.returnUrl,
          notify_url: payload.notifyUrl,
          ...payload.orderMeta,
        },
      };

      const response = await Cashfree.PGCreateOrder("2023-08-01", request);

      if (!response.data) {
        throw new Error("Failed to create order");
      }

      return {
        orderId: response.data.order_id!,
        orderStatus: response.data.order_status!,
        paymentSessionId: response.data.payment_session_id!,
        paymentLink: (response.data as { payments?: { url?: string } }).payments?.url,
      };
    } catch (error) {
      console.error("Error creating Cashfree order:", error);
      throw error;
    }
  }

  /**
   * Fetch order details
   */
  static async getOrder(orderId: string) {
    try {
      const response = await Cashfree.PGFetchOrder("2023-08-01", orderId);
      return response.data;
    } catch (error) {
      console.error("Error fetching Cashfree order:", error);
      throw error;
    }
  }

  /**
   * Get payments for an order
   */
  static async getPayments(orderId: string) {
    try {
      const response = await Cashfree.PGOrderFetchPayments("2023-08-01", orderId);
      return response.data;
    } catch (error) {
      console.error("Error fetching payments:", error);
      throw error;
    }
  }

  /**
   * Create a hosted payment link. `link_url` is an https page the frontend
   * can open directly (used by the delegate portal).
   */
  static async createLink(payload: CreateLinkPayload): Promise<LinkResult> {
    const response = await Cashfree.PGCreateLink("2023-08-01", {
      link_id: payload.linkId,
      link_amount: payload.amount,
      link_currency: "INR",
      link_purpose: payload.purpose,
      customer_details: {
        customer_name: payload.customerName,
        customer_email: payload.customerEmail,
        customer_phone: payload.customerPhone,
      },
      link_expiry_time: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      link_notify: { send_sms: false, send_email: false },
      link_meta: { return_url: payload.returnUrl, notify_url: payload.notifyUrl },
      link_notes: payload.notes,
    });
    const link = response.data;
    if (!link?.link_url) throw new Error("Cashfree did not return a payment link");
    return { linkId: payload.linkId, url: link.link_url, status: link.link_status || "ACTIVE" };
  }

  /** Fetch a payment link; `null` when it cannot be read. */
  static async getLink(linkId: string): Promise<LinkResult | null> {
    try {
      const { data } = await Cashfree.PGFetchLink("2023-08-01", linkId);
      return { linkId, url: data.link_url || "", status: data.link_status || "" };
    } catch {
      return null;
    }
  }

  /** Best-effort cancel (only ACTIVE links can be cancelled). */
  static async cancelLink(linkId: string): Promise<void> {
    await Cashfree.PGCancelLink("2023-08-01", linkId).catch(() => undefined);
  }

  /**
   * Verify webhook signature
   */
  static verifyWebhookSignature(
    signature: string,
    rawBody: string,
    timestamp: string
  ): boolean {
    try {
      Cashfree.PGVerifyWebhookSignature(signature, rawBody, timestamp);
      return true;
    } catch {
      return false;
    }
  }
}

export default CashfreeService;
