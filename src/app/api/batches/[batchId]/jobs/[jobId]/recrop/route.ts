import { recropJob } from "@/lib/pipeline/rerender";
import { readJob } from "@/lib/pipeline/store";

/**
 * Crop one poster again with the AI — propose per shape, average, review —
 * and re-render it. Clears any hand-placed crop on success.
 */
export async function POST(
  _request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/jobs/[jobId]/recrop">,
) {
  const { batchId, jobId } = await ctx.params;
  if (!(await readJob(batchId, jobId))) {
    return Response.json({ error: "Job not found." }, { status: 404 });
  }

  try {
    const result = await recropJob(batchId, jobId);
    if (!result.ok) {
      return Response.json({ error: result.error, job: result.job }, { status: 502 });
    }
    return Response.json({ job: result.job });
  } catch (cause) {
    return Response.json(
      { error: cause instanceof Error ? cause.message : String(cause) },
      { status: 500 },
    );
  }
}
