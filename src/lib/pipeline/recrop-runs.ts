import "server-only";

import { recropJob } from "@/lib/pipeline/rerender";
import { listJobs } from "@/lib/pipeline/store";
import { hasReached } from "@/lib/print/types";
import { runBackground } from "@/lib/tasks";

/**
 * Re-cropping a whole batch, in the background, with progress.
 *
 * Each poster is several Gemini calls plus a re-render — about 40 seconds —
 * so a 53-poster batch is over half an hour. Done inside one request, the
 * button sat spinning that whole time with no idea how far it had got, and a
 * reload lost even that. Now the request only STARTS the run; the batch page
 * polls for progress, and can stop it between posters.
 *
 * Deliberately in memory, on `globalThis` so a dev-server hot reload keeps
 * it. Unlike publishing, a run lost to a restart costs nothing worse than
 * wasted calls: every poster finished so far is saved on its job, and
 * starting again simply re-crops the rest (and the finished ones again).
 */

export type RecropRun = {
  state: "running" | "done" | "stopped";
  total: number;
  done: number;
  failed: number;
  skipped: number;
  /** Re-cropped, but the reviewer still had a complaint: worth a look. */
  flagged: { jobId: string; name: string; notes: string }[];
  failures: string[];
  /** The poster being cropped right now, by name. */
  current: string | null;
  startedAt: number;
  finishedAt: number | null;
  /** Set by "Stop"; the run ends after the poster in progress. */
  stopRequested: boolean;
};

const holder = globalThis as typeof globalThis & {
  __litwallsRecropRuns?: Map<string, RecropRun>;
};
const runs = (holder.__litwallsRecropRuns ??= new Map());

/** The batch's current run, or the last one this server finished. */
export function recropRun(batchId: string): RecropRun | null {
  return runs.get(batchId) ?? null;
}

export function recropRunning(batchId: string): boolean {
  return runs.get(batchId)?.state === "running";
}

/**
 * Start re-cropping a batch (or just `jobIds`) in the background. Returns the
 * run straight away; a batch already being re-cropped returns that run
 * instead, with `started: false`.
 */
export async function startRecrop(
  batchId: string,
  jobIds: string[] | null,
): Promise<{ started: boolean; run: RecropRun }> {
  const existing = runs.get(batchId);
  if (existing?.state === "running") return { started: false, run: existing };

  const run: RecropRun = {
    state: "running",
    total: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    flagged: [],
    failures: [],
    current: null,
    startedAt: Date.now(),
    finishedAt: null,
    stopRequested: false,
  };
  // Claimed before anything awaits, so two clicks cannot both start one.
  runs.set(batchId, run);

  const jobs = (await listJobs(batchId)).filter(
    (job) => jobIds === null || jobIds.includes(job.id),
  );
  run.total = jobs.length;

  void runBackground(`recrop:${batchId}`, async () => {
    try {
      // One poster at a time: each is several Gemini calls, and posters side
      // by side are the quickest way into a rate limit.
      for (const job of jobs) {
        if (run.stopRequested) {
          run.state = "stopped";
          return;
        }
        const name = job.metadata?.subject || job.sourceName;
        run.current = name;

        if (!job.probe || !hasReached(job.stage, "upscaled")) {
          run.skipped++;
          continue;
        }
        try {
          const result = await recropJob(batchId, job.id);
          if (!result.ok) {
            run.failed++;
            run.failures.push(`${name}: ${result.error}`);
            continue;
          }
          run.done++;
          const review = result.job.aiCrop?.review;
          if (review?.status === "flagged") {
            run.flagged.push({ jobId: job.id, name, notes: review.notes });
          }
        } catch (cause) {
          // One poster throwing never stops the rest.
          run.failed++;
          run.failures.push(
            `${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      }
      run.state = "done";
    } finally {
      if (run.state === "running") run.state = "done";
      run.current = null;
      run.finishedAt = Date.now();
    }
  });

  return { started: true, run };
}

/** Ask a running re-crop to stop after the poster in progress. */
export function stopRecrop(batchId: string): RecropRun | null {
  const run = runs.get(batchId);
  if (run?.state === "running") run.stopRequested = true;
  return run ?? null;
}
