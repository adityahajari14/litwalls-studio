import { catchUpOrders } from "@/lib/orders/process";

/**
 * Brings older orders up to date: adds their catalogue posters to the order's
 * Drive folder and sorts their uploads in Shopify Files. New orders are left
 * for "Check new orders". Safe to call again; orders with nothing left to do
 * are skipped.
 */
export async function POST() {
  try {
    return Response.json({ ok: true, ...(await catchUpOrders()) });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error("[orders] catch-up failed", cause);
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}
