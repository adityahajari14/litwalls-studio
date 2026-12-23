import { startOrders } from "@/lib/orders/process";

/** The "Start preparing" button above the list: queue every waiting order. */
export async function POST() {
  const result = await startOrders();

  if (!result.driveConnected) {
    return Response.json(
      { ok: false, error: "Google Drive is not connected. Connect it in Settings, then try again." },
      { status: 409 },
    );
  }
  return Response.json({ ok: true, queued: result.queued });
}
