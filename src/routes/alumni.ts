import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { validateAuthToken, AuthUser } from "../lib/auth";
import { supabase } from "../lib/supabase";
import {
  FRONT_END_BASE_URL,
  BASE_URL,
  PaymentStatus,
  WebhookSecret,
  ALUMNI_TICKET_PRICE,
} from "../constants";
import CashfreeService from "../lib/cashfree";
import { uuid } from "../lib/utils";

const alumni: FastifyPluginAsync = async (fastify, opts): Promise<void> => {
  // Auth hook for protected routes
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    // Skip auth for webhook callback
    if (request.url === "/alumni/webhook") return;

    const user = await validateAuthToken(request).catch(() => null);

    if (!user) {
      return reply.code(401).send({
        error: true,
        message: "Unauthorized",
      });
    }

    request.setDecorator("user", user);
  });

  /**
   * Register as alumni
   * Frontend sends: { name, email, phone, yearOfPassing, size }
   */
  fastify.post("/alumni/register", async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const parsedBody = AlumniBodySchema.safeParse(request.body);

    if (!parsedBody.success) {
      reply.status(400);
      return {
        error: true,
        message: "Invalid request body",
        details: parsedBody.error.format(),
      };
    }

    const { name, email, phone, yearOfPassing, size } = parsedBody.data;

    // Check for existing registration
    const { data: existing } = await supabase
      .from("alumni_registrations")
      .select("*")
      .eq("user_id", user.id)
      .single();

    if (existing) {
      switch (existing.payment_status) {
        case PaymentStatus.Confirmed:
          return {
            status: PaymentStatus.Confirmed,
            message: "Already registered successfully",
          };

        case PaymentStatus.PendingPayment:
          // Check if existing order is still valid
          if (existing.cashfree_order_id) {
            try {
              const order = await CashfreeService.getOrder(existing.cashfree_order_id);
              if (order?.order_status === "ACTIVE") {
                return {
                  status: PaymentStatus.PendingPayment,
                  orderId: existing.cashfree_order_id,
                  paymentSessionId: existing.payment_session_id,
                };
              }
            } catch {
              // Order expired or invalid, delete and create new
            }
          }
          await supabase.from("alumni_registrations").delete().eq("id", existing.id);
          break;

        default:
          await supabase.from("alumni_registrations").delete().eq("id", existing.id);
          break;
      }
    }

    // Format phone number
    let finalPhone = phone.replace(/[^0-9]/g, ""); // Keep only digits
    if (finalPhone.length === 10) {
      finalPhone = "91" + finalPhone;
    }

    const orderId = `ALUMNI_${uuid()}`;

    // Create Cashfree order
    const orderResponse = await CashfreeService.createOrder({
      orderId,
      orderAmount: ALUMNI_TICKET_PRICE,
      customerName: name,
      customerEmail: email,
      customerPhone: finalPhone,
      returnUrl: `${FRONT_END_BASE_URL}/alumni?order_id={order_id}`,
      notifyUrl: `${BASE_URL}/alumni/webhook`,
    });

    // Save registration data (matching frontend schema)
    const { error: insertError } = await supabase.from("alumni_registrations").insert({
      user_id: user.id,
      full_name: name,
      email,
      phone: finalPhone,
      year_of_passing: String(yearOfPassing),
      merchandise_size: size || null,
      payment_status: PaymentStatus.PendingPayment,
      cashfree_order_id: orderResponse.orderId,
      payment_session_id: orderResponse.paymentSessionId,
    });

    if (insertError) {
      throw new Error(`Failed to save registration: ${insertError.message}`);
    }

    return {
      status: PaymentStatus.PendingPayment,
      orderId: orderResponse.orderId,
      paymentSessionId: orderResponse.paymentSessionId,
    };
  });

  /**
   * Get registration status
   */
  fastify.get("/alumni/status", async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");

    const { data: registration } = await supabase
      .from("alumni_registrations")
      .select("*")
      .eq("user_id", user.id)
      .single();

    if (!registration) {
      reply.status(404);
      return { status: "unregistered" };
    }

    if (registration.payment_status === PaymentStatus.Confirmed) {
      return {
        status: PaymentStatus.Confirmed,
        details: {
          name: registration.full_name,
          email: registration.email,
          phone: registration.phone,
          yearOfPassing: registration.year_of_passing,
          size: registration.merchandise_size,
          orderId: registration.cashfree_order_id,
        },
      };
    }

    // Check payment status with Cashfree
    if (registration.cashfree_order_id) {
      try {
        const order = await CashfreeService.getOrder(registration.cashfree_order_id);
        const currentStatus =
          order?.order_status === "PAID"
            ? PaymentStatus.Confirmed
            : order?.order_status === "EXPIRED"
            ? PaymentStatus.Failed
            : registration.payment_status;

        if (currentStatus !== registration.payment_status) {
          await supabase
            .from("alumni_registrations")
            .update({ payment_status: currentStatus, updated_at: new Date().toISOString() })
            .eq("id", registration.id);
        }

        return {
          status: currentStatus,
          details: {
            name: registration.full_name,
            email: registration.email,
            phone: registration.phone,
            yearOfPassing: registration.year_of_passing,
            size: registration.merchandise_size,
          },
          // Include payment info if still pending
          ...(currentStatus === PaymentStatus.PendingPayment && {
            orderId: registration.cashfree_order_id,
            paymentSessionId: registration.payment_session_id,
          }),
        };
      } catch {
        // Continue with stored status
      }
    }

    return {
      status: registration.payment_status,
      details: {
        name: registration.full_name,
        email: registration.email,
        phone: registration.phone,
        yearOfPassing: registration.year_of_passing,
        size: registration.merchandise_size,
      },
    };
  });

  /**
   * Get QR code for event entry
   */
  fastify.get("/alumni/qr", async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");

    const { data: registration } = await supabase
      .from("alumni_registrations")
      .select("*")
      .eq("user_id", user.id)
      .single();

    if (!registration) {
      reply.status(404);
      return { error: "Registration not found" };
    }

    if (registration.payment_status !== PaymentStatus.Confirmed) {
      reply.status(403);
      return { error: "Payment not confirmed", status: registration.payment_status };
    }

    return {
      success: true,
      qrData: registration.cashfree_order_id,
      name: registration.full_name,
    };
  });

  /**
   * Cashfree webhook callback
   */
  fastify.post("/alumni/webhook", async function (request, reply) {
    const signature = request.headers["x-webhook-signature"] as string;
    const timestamp = request.headers["x-webhook-timestamp"] as string;

    // Verify webhook signature
    if (signature && timestamp && WebhookSecret) {
      const rawBody = JSON.stringify(request.body);
      const isValid = CashfreeService.verifyWebhookSignature(signature, rawBody, timestamp);

      if (!isValid) {
        reply.status(401);
        return { error: "Invalid signature" };
      }
    }

    const payload = request.body as WebhookPayload;

    if (!payload?.data?.order?.order_id) {
      reply.status(400);
      return { error: "Invalid payload" };
    }

    const orderId = payload.data.order.order_id;
    const orderStatus = payload.data.order.order_status;

    const { data: registration } = await supabase
      .from("alumni_registrations")
      .select("*")
      .eq("cashfree_order_id", orderId)
      .single();

    if (!registration) {
      reply.status(404);
      return { error: "Registration not found" };
    }

    let newStatus: PaymentStatus | undefined;

    if (orderStatus === "PAID") {
      newStatus = PaymentStatus.Confirmed;
    } else if (orderStatus === "EXPIRED" || orderStatus === "CANCELLED") {
      newStatus = PaymentStatus.Failed;
    }

    if (newStatus && newStatus !== registration.payment_status) {
      await supabase
        .from("alumni_registrations")
        .update({ payment_status: newStatus, updated_at: new Date().toISOString() })
        .eq("id", registration.id);
    }

    return { success: true, message: "Webhook processed" };
  });
};

// Validation schema (matches frontend AlumniDraft)
const AlumniBodySchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  email: z.email("Invalid email address"),
  phone: z.string().min(7, "Invalid phone number"),
  yearOfPassing: z.coerce.string().regex(/^\d{4}$/, "Must be a 4-digit year"),
  size: z.string().optional().nullable(),
});

interface WebhookPayload {
  data: {
    order: {
      order_id: string;
      order_status: string;
      order_amount: number;
    };
    payment?: {
      cf_payment_id: string;
      payment_status: string;
      payment_amount: number;
      payment_method: string;
    };
  };
  event_time: string;
  type: string;
}

export default alumni;
