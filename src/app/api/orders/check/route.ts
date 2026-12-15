import { checkNewOrders } from "@/lib/orders/process";

/**
 * The "Check new orders" button.
 *
 * Reads Shopify, records the orders Studio has not seen, and starts preparing
 * them in the background. Returns at once with what it found; progress shows on
 * the Orders screen.
 */
export async function POST() {
  try {
    return Response.json({ ok: true, ...(await checkNewOrders()) });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error("[orders] check failed", cause);
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}
