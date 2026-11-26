import { recropJob } from "@/lib/pipeline/rerender";
import { listJobs, readBatch } from "@/lib/pipeline/store";
import { hasReached } from "@/lib/print/types";

/**
 * Re-crop every poster in a batch (or just `jobIds`) with the AI.
 *
 * One poster at a time, like regenerating text: each is several Gemini calls
 * (a proposal per shape plus one to three reviews), and running posters side
 * by side is the quickest way into a rate limit. One failing poster never
 * stops the rest.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/batches/[batchId]/recrop">,
) {
  const { batchId } = await ctx.params;
  if (!(await readBatch(batchId))) {
    return Response.json({ error: "Batch not found." }, { status: 404 });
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

  const jobs = (await listJobs(batchId)).filter(
    (job) => only === null || only.includes(job.id),
  );
  const counts = { updated: 0, skipped: 0, failed: 0, flagged: 0 };
  const failures: string[] = [];

  for (const job of jobs) {
    if (!job.probe || !hasReached(job.stage, "upscaled")) {
      counts.skipped++;
      continue;
    }
    try {
      const result = await recropJob(batchId, job.id);
      if (result.ok) {
        counts.updated++;
        if (result.job.aiCrop?.review.status === "flagged") counts.flagged++;
      } else {
        counts.failed++;
        failures.push(`${job.sourceName}: ${result.error}`);
      }
    } catch (cause) {
      counts.failed++;
      failures.push(
        `${job.sourceName}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  return Response.json({ ...counts, failures });
}
