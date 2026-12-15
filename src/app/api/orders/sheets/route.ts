import { driveConnected } from "@/lib/drive/auth";
import { isPhotoFormatId, type PhotoFormatId } from "@/lib/orders/photo-formats";
import { collectPool } from "@/lib/orders/pool-plan";
import { enqueueSheets } from "@/lib/orders/process";
import { listOrders } from "@/lib/orders/store";

/**
 * The "Make sheets" button.
 *
 * Puts the waiting prints on sheets, partly filled ones included — it only ever
 * runs because someone pressed it. Optionally limited to one print type with
 * `{ "format": "retro-a6" }`. Returns at once; progress shows on the screen.
 */
export async function POST(request: Request) {
  let format: PhotoFormatId | undefined;
  try {
    const body = (await request.json()) as { format?: unknown };
    if (typeof body.format === "string") {
      if (!isPhotoFormatId(body.format)) {
        return Response.json({ ok: false, error: "Unknown print type." }, { status: 400 });
      }
      format = body.format;
    }
  } catch {
    // No body means every print type.
  }

  if (!(await driveConnected())) {
    return Response.json(
      { ok: false, error: "Google Drive is not connected. Connect it in Settings first." },
      { status: 409 },
    );
  }

  const pool = collectPool(await listOrders());
  const waiting = [...pool].filter(([id]) => !format || id === format).reduce((n, [, e]) => n + e.length, 0);
  if (waiting === 0) {
    return Response.json({ ok: false, error: "No prints are waiting for a sheet." }, { status: 409 });
  }

  const started = enqueueSheets(format ? [format] : undefined);
  return Response.json({ ok: true, started, prints: waiting });
}
