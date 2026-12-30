"use client";

import { useState } from "react";

import { OrderRow, plural, when } from "@/app/orders/order-row";
import { Badge, Button, ButtonAnchor, Card } from "@/components/ui";
import { PAPER_IDS, PAPERS } from "@/lib/orders/pieces";
import type { JobState, JobView } from "@/lib/orders/view";

export type JobAction = "retry" | "cancel" | "sheets" | "remove" | "skip" | "delete";

const LABEL: Record<JobState, string> = {
  queued: "In line",
  preparing: "Preparing",
  stopping: "Stopping",
  attention: "Needs attention",
  stopped: "Stopped",
  ready: "Ready for sheets",
  making: "Making sheets",
  done: "Sheets ready",
};

const TONE = {
  queued: "neutral",
  preparing: "accent",
  stopping: "neutral",
  attention: "danger",
  stopped: "warn",
  ready: "accent",
  making: "accent",
  done: "ok",
} as const;

/** "5 sheets of 13 × 19, 1 sheet of 12 × 18" */
function paperCount(job: JobView): string {
  return [...PAPER_IDS]
    .reverse()
    .map((paper) => ({ paper, count: job.sheets.filter((sheet) => sheet.paper === paper).length }))
    .filter(({ count }) => count > 0)
    .map(({ paper, count }) => `${plural(count, "sheet")} of ${PAPERS[paper].label}`)
    .join(", ");
}

/** "84 MB" */
function fileSize(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

/** One print job: its orders, how far it is, its sheets and their PDFs. */
export function JobCard({
  job,
  acting,
  onAction,
}: {
  job: JobView;
  /** A button of this card was just pressed. */
  acting: boolean;
  onAction: (action: JobAction, body?: Record<string, string>) => void;
}) {
  const [showSheets, setShowSheets] = useState(false);
  const idle = job.state === "attention" || job.state === "stopped" || job.state === "ready";
  const canEdit = idle && !job.sheetsAt;
  const nothingToPrint = job.state === "done" && !job.sheetsAt;

  function askDelete() {
    const name = `job ${String(job.number).padStart(4, "0")}`;
    if (
      confirm(
        `Delete ${name}? Its sheets are deleted for good and its orders go back to New orders. To print them again, put them in a new job before you press Check new orders: orders still tagged print-files-ready in Shopify leave New orders then.`,
      )
    ) {
      onAction("delete");
    }
  }

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-ink-900">
              Job {String(job.number).padStart(4, "0")}
            </h3>
            <Badge tone={TONE[job.state]}>{nothingToPrint ? "Nothing to print" : LABEL[job.state]}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-ink-500">
            {plural(job.orders.length, "order")} ({job.orders.map((order) => order.name).join(", ")}) ·{" "}
            {when(job.createdAt)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {job.sheets.length > 0 ? (
            <Button size="sm" onClick={() => setShowSheets(!showSheets)} aria-expanded={showSheets}>
              {showSheets ? "Hide preview" : "Preview"}
            </Button>
          ) : null}
          {job.state === "ready" ? (
            <Button variant="primary" size="sm" onClick={() => onAction("sheets")} disabled={acting}>
              Make sheets
            </Button>
          ) : null}
          {job.state === "attention" || job.state === "stopped" ? (
            <Button variant="primary" size="sm" onClick={() => onAction("retry")} disabled={acting}>
              {job.state === "stopped" ? "Continue" : "Retry"}
            </Button>
          ) : null}
          {job.pdfs.map(({ paper, pages, bytes }) => (
            <ButtonAnchor
              key={paper}
              variant="primary"
              size="sm"
              href={`/api/orders/jobs/${job.number}/pdf/${paper}`}
              title={`${plural(pages, "page")}, ${fileSize(bytes)}`}
            >
              Download {PAPERS[paper].label} PDF
            </ButtonAnchor>
          ))}
          {job.sheetsAt && (job.state === "done" || job.state === "attention") ? (
            <Button variant="danger" size="sm" onClick={askDelete} disabled={acting}>
              Delete job
            </Button>
          ) : null}
          {!job.sheetsAt && job.state !== "making" && job.state !== "done" ? (
            <Button
              variant="danger"
              size="sm"
              onClick={() => onAction("cancel")}
              disabled={acting || job.state === "stopping"}
            >
              {job.state === "stopping" ? "Stopping…" : "Cancel job"}
            </Button>
          ) : null}
        </div>
      </div>

      {job.state === "preparing" || job.state === "stopping" ? (
        <div className="mt-3">
          <div
            role="progressbar"
            aria-label={`Job ${job.number} progress`}
            aria-valuemin={0}
            aria-valuemax={job.items}
            aria-valuenow={job.prepared}
            className="h-1.5 overflow-hidden rounded-full bg-paper-300"
          >
            <div
              className="h-full rounded-full bg-accent-500 transition-all"
              style={{ width: `${job.items ? (job.prepared / job.items) * 100 : 0}%` }}
            />
          </div>
          <p className="mt-1.5 text-xs text-ink-500">
            {job.prepared} of {plural(job.items, "item")} prepared
          </p>
        </div>
      ) : null}
      {job.activity ? <p className="mt-1 text-xs text-accent-700">{job.activity}</p> : null}
      {job.error ? <p className="mt-2 text-xs text-danger-700">{job.error}</p> : null}
      {job.state === "attention" && job.sheetsAt ? (
        <p className="mt-2 text-xs text-warn-700">
          The sheets are made and can be downloaded. Some orders are not marked ready in Shopify yet;
          press Retry to finish that.
        </p>
      ) : null}
      {job.sheetsAt && job.pdfs.length === 0 ? (
        <p className="mt-2 text-xs text-ink-600">
          These sheets are from before Studio made PDFs. To get a PDF, delete this job and start its
          orders again.
        </p>
      ) : null}
      {canEdit && job.state === "attention" && !job.error ? (
        <p className="mt-2 text-xs text-ink-600">
          Press Retry, or take the failed order out so the rest can go ahead.
        </p>
      ) : null}
      {job.sheets.length > 0 ? (
        <p className="mt-2 text-sm text-ink-700">{paperCount(job)}</p>
      ) : null}

      {showSheets && job.sheets.length > 0 ? <Sheets job={job} /> : null}

      <details open={job.state === "attention"} className="mt-3 border-t border-paper-300/60 pt-2">
        <summary className="cursor-pointer text-xs font-medium text-ink-600 hover:text-ink-900">
          Orders in this job
        </summary>
        <div className="divide-y divide-paper-300/60">
          {job.orders.map((order) => (
            <OrderRow
              key={order.id}
              order={order}
              badge={
                order.status === "failed" ? (
                  <Badge tone="danger">Needs attention</Badge>
                ) : order.active ? (
                  <Badge tone="accent">Preparing</Badge>
                ) : order.status === "partial" ? (
                  <Badge tone="ok">Prints ready</Badge>
                ) : order.status === "done" ? (
                  <Badge tone="ok">Done</Badge>
                ) : (
                  <Badge>Waiting</Badge>
                )
              }
              actions={
                canEdit ? (
                  <Button size="sm" onClick={() => onAction("remove", { orderId: order.id })} disabled={acting}>
                    Take out of job
                  </Button>
                ) : null
              }
              onSkip={
                canEdit
                  ? (item) => onAction("skip", { orderId: order.id, lineId: item.lineId })
                  : undefined
              }
            />
          ))}
        </div>
      </details>
    </Card>
  );
}

function Sheets({ job }: { job: JobView }) {
  return (
    <ul className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
      {job.sheets.map((sheet, index) => {
        const src = `/api/orders/jobs/${job.number}/preview/${index}?v=${encodeURIComponent(job.version)}`;
        const { width, height } = PAPERS[sheet.paper].pixels;
        return (
          <li key={index} className="text-xs text-ink-600">
            <a href={src} target="_blank" rel="noreferrer" title="Open larger">
              {/* Drawn on request at a small size; next/image would only re-encode it. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={src}
                alt={`Sheet ${index + 1}: ${sheet.contents}`}
                width={width}
                height={height}
                loading="lazy"
                className="h-auto w-full rounded border border-paper-400 bg-white"
              />
            </a>
            <p className="mt-1.5 font-medium text-ink-800">
              {PAPERS[sheet.paper].label} · page {sheet.page}
            </p>
            <p>{sheet.contents}
            </p>
            <p>{sheet.orders.join(", ")}</p>
            {sheet.room ? <p className="text-warn-700">Room for {sheet.room}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}
