import { cancelOrders } from "@/lib/orders/process";

/** The "Cancel all" button: stop preparing every queued and running order. */
export async function POST() {
  return Response.json({ ok: true, ...(await cancelOrders()) });
}
