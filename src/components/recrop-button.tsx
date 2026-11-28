"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui";

/** Mirrors `RecropRun` in lib/pipeline/recrop-runs.ts (server-only). */
type RecropRun = {
  state: "running" | "done" | "stopped";
  total: number;
  done: number;
  failed: number;
  skipped: number;
  flagged: { jobId: string; name: string; notes: string }[];
  failures: string[];
  current: string | null;
  startedAt: number;
  finishedAt: number | null;
  stopRequested: boolean;
};

/** A finished run is still worth reporting this long after it ended — e.g.
 *  the page was reloaded just as it finished. */
const SHOW_FINISHED_MS = 10 * 60 * 1000;

/**
 * Re-crop every poster in the batch with the AI: a fresh proposal per print
 * shape, averaged into one crop, checked by a second model, re-rendered.
 *
 * Runs on the server in the background — about 40 seconds a poster — so this
 * starts it and then follows it: progress, the poster in hand, a Stop button,
 * and at the end which posters the reviewer flagged. It picks up a run
 * started from another tab, or from this one before a reload.
 */
export function RecropButton({ batchId }: { batchId: string }) {
  const router = useRouter();
  const [run, setRun] = useState<RecropRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  // Whether this page has seen the run in progress. A run that finished
  // long before the page was opened is old news and not shown.
  const sawRunning = useRef(false);

  const check = useCallback(async () => {
    try {
      const response = await fetch(`/api/batches/${batchId}/recrop`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const body = (await response.json()) as { run: RecropRun | null };
      const next = body.run;
      const wasRunning = sawRunning.current;
      if (next?.state === "running") {
        sawRunning.current = true;
        setShowSummary(false);
      } else if (next) {
        sawRunning.current = false;
        // It just finished: show the batch as it now is, and the summary.
        if (wasRunning) router.refresh();
        if (
          wasRunning ||
          (next.finishedAt !== null && Date.now() - next.finishedAt < SHOW_FINISHED_MS)
        ) {
          setShowSummary(true);
        }
      }
      setRun(next);
    } catch {
      // Transient; the next tick asks again.
    }
  }, [batchId, router]);

  const running = run?.state === "running";

  useEffect(() => {
    const first = setTimeout(check, 0);
    // Often while a run is going; rarely otherwise, just to notice a run
    // started from another tab.
    const timer = setInterval(check, running ? 3000 : 15000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [check, running]);

  async function start() {
    if (
      !window.confirm(
        "Re-crop every poster in this batch with the AI?\n\n" +
          "Each poster gets a new crop for every size, checked by a second model, " +
          "and is re-rendered — replacing any crop placed by hand. Published " +
          "products change once you republish.\n\n" +
          "It runs in the background (about 40 seconds a poster); you can leave " +
          "this page and come back, or stop it part way.",
      )
    ) {
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const response = await fetch(`/api/batches/${batchId}/recrop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await response.json().catch(() => null);
      if (body?.run) {
        sawRunning.current = true;
        setShowSummary(false);
        setRun(body.run);
      }
      if (!response.ok) {
        setError(body?.error ?? `Could not start (HTTP ${response.status}).`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    try {
      const response = await fetch(`/api/batches/${batchId}/recrop`, {
        method: "DELETE",
      });
      const body = await response.json().catch(() => null);
      if (body?.run) setRun(body.run);
    } catch {
      // The next poll shows whether it took.
    }
  }

  return (
    <>
      {running && run ? (
        <>
          <Button disabled>
            Re-cropping {run.done + run.failed + run.skipped} of {run.total}…
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={stop}
            disabled={run.stopRequested}
            title="Stop after the poster in progress. Posters already re-cropped keep their new crop."
          >
            {run.stopRequested ? "Stopping…" : "Stop"}
          </Button>
          {run.current ? (
            <span className="animate-fade-rise truncate text-xs text-ink-500">
              {run.current}
            </span>
          ) : null}
        </>
      ) : (
        <Button onClick={start} disabled={starting}>
          {starting ? "Starting…" : "Re-crop all with AI"}
        </Button>
      )}

      {error ? (
        <span className="animate-fade-rise text-xs text-danger-700">{error}</span>
      ) : null}

      {showSummary && run && !running ? <Summary run={run} batchId={batchId} /> : null}
    </>
  );
}

function Summary({ run, batchId }: { run: RecropRun; batchId: string }) {
  const parts = [`${run.done} re-cropped`];
  if (run.flagged.length) parts.push(`${run.flagged.length} flagged for a look`);
  if (run.skipped) parts.push(`${run.skipped} not processed yet`);
  if (run.failed) parts.push(`${run.failed} failed`);
  if (run.state === "stopped") {
    const left = run.total - run.done - run.failed - run.skipped;
    parts.push(`stopped with ${left} left`);
  }

  return (
    <div className="animate-fade-rise w-full text-xs">
      <p className="text-ink-600">Re-crop finished: {parts.join(", ")}.</p>
      {run.flagged.length > 0 ? (
        <ul className="mt-1 space-y-0.5">
          {run.flagged.map((item) => (
            <li key={item.jobId}>
              <Link
                href={`/batches/${batchId}/jobs/${item.jobId}`}
                className="text-accent-700 underline hover:text-accent-600"
              >
                {item.name}
              </Link>
              {item.notes ? <span className="text-ink-400"> — {item.notes}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {run.failures.length > 0 ? (
        <ul className="mt-1 space-y-0.5 text-danger-700">
          {run.failures.map((failure) => (
            <li key={failure}>{failure}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
