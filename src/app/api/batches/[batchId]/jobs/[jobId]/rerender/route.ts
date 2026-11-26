import { rerenderJob } from "@/lib/pipeline/rerender";
import { readJob, updateJob } from "@/lib/pipeline/store";

/**
 * Re-cut the print files and mockups after a crop or template change.
 * See `rerenderJob` for why everything is regenerated rather than diffed.
 */
export async function POST(
  _request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/jobs/[jobId]/rerender">,
) {
  const { batchId, jobId } = await ctx.params;

  const job = await readJob(batchId, jobId);
  if (!job) return Response.json({ error: "Job not found." }, { status: 404 });
  if (!job.probe) {
    return Response.json(
      { error: "This poster has not been processed yet." },
      { status: 409 },
    );
  }

  try {
    return Response.json({ job: await rerenderJob(batchId, jobId) });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    await updateJob(batchId, jobId, (current) => ({
      ...current,
      status: { kind: "failed", stage: "cropped", message, at: Date.now() },
    }));
    return Response.json({ error: message }, { status: 500 });
  }
}
