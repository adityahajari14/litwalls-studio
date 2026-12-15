import { retryOrder } from "@/lib/orders/process";

/** Put an order's failed items back in line and start it again. */
export async function POST(_request: Request, ctx: RouteContext<"/api/orders/[orderId]/retry">) {
  const { orderId } = await ctx.params;

  if (!/^\d{1,20}$/.test(orderId)) {
    return Response.json({ ok: false, error: "Not an order id." }, { status: 400 });
  }

  const started = await retryOrder(orderId);
  return Response.json(
    started
      ? { ok: true }
      : { ok: false, error: "Could not start it. Check that Google Drive is connected and the order is not already running." },
    { status: started ? 200 : 409 },
  );
}
