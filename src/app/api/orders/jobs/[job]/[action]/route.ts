import {
  addToPrintJob,
  cancelPrintJob,
  deletePrintJob,
  removeFromPrintJob,
  requestSheets,
  resumePrintJob,
  skipItem,
  type JobResult,
} from "@/lib/orders/process";

const isOrderId = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,20}$/.test(value);

/**
 * Everything that can be done to a job.
 *
 *   add      { orderIds }        put more orders in it
 *   remove   { orderId }         send one order back to New orders
 *   skip     { orderId, lineId } print an order without one failed item
 *   retry                        try again, or carry on after a restart
 *   cancel                       close it and send its orders back
 *   sheets                       make its sheets
 *   delete                       throw its sheets away and send its orders back
 *
 * Returns at once; the work goes on in the background and shows on the screen.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/orders/jobs/[job]/[action]">,
) {
  const { job, action } = await ctx.params;
  const bad = (error: string, status = 400) => Response.json({ ok: false, error }, { status });

  if (!/^\d{1,9}$/.test(job)) return bad("Not a job number.");
  const number = Number(job);
  const body = ((await request.json().catch(() => null)) ?? {}) as {
    orderIds?: unknown;
    orderId?: unknown;
    lineId?: unknown;
  };

  let result: JobResult;
  switch (action) {
    case "add":
      if (!Array.isArray(body.orderIds) || !body.orderIds.every(isOrderId)) {
        return bad("Not a list of orders.");
      }
      result = await addToPrintJob(number, body.orderIds);
      break;
    case "remove":
      if (!isOrderId(body.orderId)) return bad("Not an order id.");
      result = await removeFromPrintJob(number, body.orderId);
      break;
    case "skip":
      if (!isOrderId(body.orderId) || typeof body.lineId !== "string") return bad("Not an order item.");
      result = await skipItem(number, body.orderId, body.lineId);
      break;
    case "retry":
      result = await resumePrintJob(number);
      break;
    case "cancel":
      result = await cancelPrintJob(number);
      break;
    case "delete":
      result = await deletePrintJob(number);
      break;
    case "sheets":
      result = await requestSheets(number);
      break;
    default:
      return bad("Unknown action.", 404);
  }
  return Response.json(result, { status: result.ok ? 200 : 409 });
}
