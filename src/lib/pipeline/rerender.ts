import "server-only";

import { findFocalPoint } from "@/lib/gemini/focal";
import { jobAsset } from "@/lib/pipeline/paths";
import { cropWithAi } from "@/lib/pipeline/stages/analyze";
import { cropAll } from "@/lib/pipeline/stages/crop";
import { renderMockups } from "@/lib/pipeline/stages/mockup";
import { MASTER_FILE } from "@/lib/pipeline/stages/upscale";
import { readJob, updateJob } from "@/lib/pipeline/store";
import { hasReached, pinDriveHashes, type PosterJob } from "@/lib/print/types";

/**
 * Re-cut a poster's print files and mockups from its current crop.
 *
 * Everything is regenerated rather than diffed: working out precisely which
 * files a crop change invalidates is fiddly, and the cost of being wrong is
 * publishing a stale file. One poster takes a couple of seconds.
 *
 * The Drive copies are pinned to the hashes of the OLD files first, so any
 * print file that comes out different is seen as stale on Drive and replaced
 * at the next republish or re-file.
 */
export async function rerenderJob(batchId: string, jobId: string): Promise<PosterJob> {
  const job = await readJob(batchId, jobId);
  if (!job) throw new Error("Job not found.");
  if (!job.probe) throw new Error("This poster has not been processed yet.");

  const assets = await cropAll(job);
  // Mockups are built from the freshly cut files, so from the updated job.
  const mockups = await renderMockups({ ...job, assets });

  return updateJob(batchId, jobId, (current) => ({
    ...current,
    drive: pinDriveHashes(current),
    assets,
    mockups,
    status: { kind: "needs-review" },
  }));
}

/**
 * Ask the model to crop a poster again from scratch — propose, average,
 * review — then re-render it if it has been rendered before.
 *
 * A successful re-crop clears every hand-placed crop (the shared adjustment
 * and any unlinked sizes): asking for a fresh AI crop and then still printing
 * the old manual one would look like the button did nothing. A failed one
 * changes nothing at all.
 */
export async function recropJob(
  batchId: string,
  jobId: string,
): Promise<{ job: PosterJob; ok: boolean; error?: string }> {
  const job = await readJob(batchId, jobId);
  if (!job) throw new Error("Job not found.");
  if (!job.probe || !hasReached(job.stage, "upscaled")) {
    return { job, ok: false, error: "Not processed far enough to crop yet — run the batch first." };
  }

  // The subject box is the crop model's hint and the geometric fallback, so
  // a poster that never got a real one is given another try.
  const focal =
    job.focal && job.focal.source !== "fallback"
      ? job.focal
      : await findFocalPoint({
          image: jobAsset(batchId, jobId, MASTER_FILE),
          sourceName: job.sourceName,
        });

  const aiCrop = await cropWithAi({ ...job, focal });
  if (!aiCrop) {
    return { job, ok: false, error: "Gemini did not return a crop — nothing was changed." };
  }

  let updated = await updateJob(batchId, jobId, (current) => ({
    ...current,
    focal,
    aiCrop,
    aiCrops: undefined,
    cropFrame: null,
    cropOverrides: {},
  }));

  if (hasReached(updated.stage, "cropped")) {
    updated = await rerenderJob(batchId, jobId);
  }
  return { job: updated, ok: true };
}
