import { recropRun, startRecrop, stopRecrop } from "@/lib/pipeline/recrop-runs";
import { readBatch } from "@/lib/pipeline/store";
import { currentRun } from "@/lib/shopify/publish-runs";

/**
 * Re-crop every poster in a batch (or just `jobIds`) with the AI, in the
 * background. POST starts it and returns at once; GET reports progress;
 * DELETE stops it after the poster in progress. See `recrop-runs.ts`.
 */

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/recrop">,
) {
  const { batchId } = await ctx.params;
  return Response.json({ run: recropRun(batchId) });
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/recrop">,
) {
  const { batchId } = await ctx.params;
  if (!(await readBatch(batchId))) {
    return Response.json({ error: "Batch not found." }, { status: 404 });
  }

  // A re-crop rewrites the very print files and mockups a publish is busy
  // uploading; running both at once could send a half-written file.
  const publishing = await currentRun(batchId);
  if (publishing) {
    return Response.json(
      {
        error:
          "This batch is being published right now. Re-crop once that has finished.",
      },
      { status: 409 },
    );
  }

  let only: string[] | null = null;
  try {
    const body = (await request.json()) as { jobIds?: unknown };
    if (Array.isArray(body.jobIds)) {
      only = body.jobIds.filter((id): id is string => typeof id === "string");
    }
  } catch {
    // No body: the whole batch.
  }

  const { started, run } = await startRecrop(batchId, only);
  if (!started) {
    return Response.json(
      { error: "This batch is already being re-cropped.", run },
      { status: 409 },
    );
  }
  return Response.json({ run }, { status: 202 });
}

export async function DELETE(
  _request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/recrop">,
) {
  const { batchId } = await ctx.params;
  return Response.json({ run: stopRecrop(batchId) });
}
