import { ordersSnapshot } from "@/lib/orders/snapshot";

/** New orders, every job and what the worker is doing. Polled by the Orders screen. */
export async function GET() {
  return Response.json(await ordersSnapshot());
}
