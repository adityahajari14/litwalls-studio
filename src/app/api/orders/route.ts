import { ordersSnapshot } from "@/lib/orders/snapshot";

/** Every order Studio knows about, what is waiting for a sheet, and what the worker is doing. Polled by the Orders screen. */
export async function GET() {
  return Response.json(await ordersSnapshot());
}
