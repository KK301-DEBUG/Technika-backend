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
        paymentLink: response.data.payments?.url,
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
