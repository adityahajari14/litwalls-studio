import { createPrintJob } from "@/lib/orders/process";

/** The "Start job" button: `{ "orderIds": ["6001…", …] }` become one job. */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { orderIds?: unknown } | null;
  const ids = body?.orderIds;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && /^\d{1,20}$/.test(id))) {
    return Response.json({ ok: false, error: "Not a list of orders." }, { status: 400 });
  }

  const result = await createPrintJob(ids);
  return Response.json(result, { status: result.ok ? 200 : 409 });
}
