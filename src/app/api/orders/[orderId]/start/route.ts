import { startOrders } from "@/lib/orders/process";

/** Start preparing one waiting order. */
export async function POST(_request: Request, ctx: RouteContext<"/api/orders/[orderId]/start">) {
  const { orderId } = await ctx.params;

  if (!/^\d{1,20}$/.test(orderId)) {
    return Response.json({ ok: false, error: "Not an order id." }, { status: 400 });
  }

  const { queued } = await startOrders(orderId);
  return Response.json(
    queued
      ? { ok: true }
      : { ok: false, error: "Could not start it. Check that Google Drive is connected and the order is waiting." },
    { status: queued ? 200 : 409 },
  );
}
