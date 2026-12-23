import { cancelOrders } from "@/lib/orders/process";

/** Stop preparing one order. */
export async function POST(_request: Request, ctx: RouteContext<"/api/orders/[orderId]/cancel">) {
  const { orderId } = await ctx.params;

  if (!/^\d{1,20}$/.test(orderId)) {
    return Response.json({ ok: false, error: "Not an order id." }, { status: 400 });
  }

  return Response.json({ ok: true, ...(await cancelOrders(orderId)) });
}
