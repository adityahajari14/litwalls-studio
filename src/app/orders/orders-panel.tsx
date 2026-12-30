"use client";

import { useCallback, useEffect, useState } from "react";

import { JobCard, type JobAction } from "@/app/orders/job-card";
import { OrderRow, plural } from "@/app/orders/order-row";
import { Badge, Button, Card, Empty, Input, Section, Select } from "@/components/ui";
import type { JobView, OrdersPayload } from "@/lib/orders/view";

/** How many finished jobs and old orders show before "Show all". */
const PAGE = 10;

const BUSY = new Set<JobView["state"]>(["queued", "preparing", "stopping", "making"]);

/**
 * The Orders screen: choose new orders, start them as a job, and follow each
 * job to its sheets and its PDFs.
 *
 * Nothing here runs by itself. "Check new orders" only reads Shopify; a job
 * starts, and its sheets are made, when someone presses the button.
 */
export function OrdersPanel({ initial }: { initial: OrdersPayload }) {
  const [data, setData] = useState(initial);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  /** The job whose button was just pressed, or "new" for the New orders buttons. */
  const [acting, setActing] = useState<number | "new" | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState("");
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/orders", { cache: "no-store" });
      if (response.ok) setData(await response.json());
    } catch {
      // Transient: the next tick tries again.
    }
  }, []);

  const busy =
    data.jobs.some((job) => BUSY.has(job.state)) || data.newOrders.some((order) => order.active);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, [busy, refresh]);

  const free = data.newOrders.filter((order) => !order.active);
  // Only what is still there counts: an order may have gone into a job since.
  const chosen = free.filter((order) => picked.has(order.id)).map((order) => order.id);
  const openJobs = data.jobs.filter((job) => !job.sheetsAt && job.state !== "done" && job.state !== "making" && job.state !== "stopping");
  const addTo = openJobs.find((job) => String(job.number) === target);

  const wanted = search.trim().replace(/^#/, "");
  const matches = (name: string) => !wanted || name.replace(/^#/, "").includes(wanted);
  const jobs = data.jobs.filter((job) => job.orders.some((order) => matches(order.name)) || (!wanted && job.orders.length === 0));
  const current = jobs.filter((job) => job.state !== "done");
  const finished = jobs.filter((job) => job.state === "done");
  const earlier = data.earlier.filter((order) => matches(order.name));
  const newOrders = data.newOrders.filter((order) => matches(order.name));
  const limit = showAll || wanted ? Infinity : PAGE;

  async function send(path: string, body: unknown, from: number | "new"): Promise<boolean> {
    setActing(from);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!result.ok) setNotice({ tone: "error", text: result.error ?? "That did not work." });
      await refresh();
      return Boolean(result.ok);
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "That did not work." });
      return false;
    } finally {
      setActing(null);
    }
  }

  async function check() {
    setChecking(true);
    setNotice(null);
    try {
      const response = await fetch("/api/orders/check", { method: "POST" });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        setNotice({ tone: "error", text: body.error ?? "Could not reach Shopify." });
      } else {
        const found = body.added > 0 ? `${plural(body.added, "new order")} found.` : "No new orders.";
        const removed =
          body.removed > 0
            ? ` ${plural(body.removed, "order")} already marked print-files-ready in Shopify moved to Earlier orders.`
            : "";
        setNotice({ tone: "ok", text: found + removed });
      }
      await refresh();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "Check failed." });
    } finally {
      setChecking(false);
    }
  }

  async function start() {
    const path = addTo ? `/api/orders/jobs/${addTo.number}/add` : "/api/orders/jobs";
    if (await send(path, { orderIds: chosen }, "new")) {
      setPicked(new Set());
      setTarget("");
    }
  }

  function toggle(id: string) {
    const next = new Set(picked);
    if (!next.delete(id)) next.add(id);
    setPicked(next);
  }

  const onJob = (job: JobView) => async (action: JobAction, body: Record<string, string> = {}) => {
    const ok = await send(`/api/orders/jobs/${job.number}/${action}`, body, job.number);
    if (ok && action === "delete") {
      setNotice({
        tone: "ok",
        text: `Job ${String(job.number).padStart(4, "0")} deleted. Its orders are back in New orders. To print them again, start a job with them before you check for new orders.`,
      });
    }
  };

  return (
    <div className="space-y-8">
      <Card className="flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div className="min-w-0 text-sm text-ink-600">
          <p>Check for new orders, then choose which ones to print together.</p>
          {notice ? (
            <p
              role="status"
              className={`mt-1 text-xs ${notice.tone === "error" ? "text-danger-700" : "text-ok-700"}`}
            >
              {notice.text}
            </p>
          ) : null}
          {!data.driveConnected ? (
            <p className="mt-1 text-xs text-warn-700">
              Google Drive is not connected. Connect it in Settings before starting a job.
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Find order number"
            aria-label="Find an order by its number"
            className="!w-44"
          />
          <Button variant={free.length > 0 ? "secondary" : "primary"} onClick={check} disabled={checking}>
            {checking ? "Checking…" : "Check new orders"}
          </Button>
        </div>
      </Card>

      <Section title={`New orders (${newOrders.length})`}>
        {data.newOrders.length === 0 ? (
          <Empty title="No new orders">Press Check new orders to look for some in Shopify.</Empty>
        ) : newOrders.length === 0 ? (
          <Empty title={`No new order matches “${search.trim()}”`}>
            {current.length + finished.length + earlier.length > 0 ? "It is further down." : "Nor does any job or earlier order."}
          </Empty>
        ) : (
          <Card className="px-4 py-2">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-paper-300/60 py-2">
              <label className="flex items-center gap-2 text-sm text-ink-700">
                <input
                  type="checkbox"
                  className="size-4 accent-accent-500"
                  checked={free.length > 0 && chosen.length === free.length}
                  onChange={(event) =>
                    setPicked(new Set(event.target.checked ? free.map((order) => order.id) : []))
                  }
                />
                Select all
              </label>
              <div className="flex flex-wrap items-center gap-2">
                {openJobs.length > 0 ? (
                  <Select
                    value={addTo ? target : ""}
                    onChange={(event) => setTarget(event.target.value)}
                    aria-label="Which job the chosen orders go in"
                    className="!w-auto"
                  >
                    <option value="">As a new job</option>
                    {openJobs.map((job) => (
                      <option key={job.number} value={job.number}>
                        Add to job {String(job.number).padStart(4, "0")}
                      </option>
                    ))}
                  </Select>
                ) : null}
                <Button
                  variant="primary"
                  onClick={start}
                  disabled={chosen.length === 0 || acting === "new" || !data.driveConnected}
                >
                  {addTo ? "Add to job" : "Start job"} ({plural(chosen.length, "order")})
                </Button>
              </div>
            </div>
            <div className="divide-y divide-paper-300/60">
              {newOrders.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  lead={
                    <input
                      type="checkbox"
                      className="size-4 accent-accent-500"
                      aria-label={`Choose order ${order.name}`}
                      checked={picked.has(order.id)}
                      disabled={order.active}
                      onChange={() => toggle(order.id)}
                    />
                  }
                  badge={
                    order.active ? (
                      <Badge tone="accent">Preparing</Badge>
                    ) : order.status === "failed" || order.items.some((item) => item.status === "failed") ? (
                      <Badge tone="danger">Has a problem</Badge>
                    ) : null
                  }
                />
              ))}
            </div>
          </Card>
        )}
      </Section>

      {current.length > 0 ? (
        <Section title={`Jobs in progress (${current.length})`}>
          <div className="space-y-3">
            {current.map((job) => (
              <JobCard key={job.number} job={job} acting={acting === job.number} onAction={onJob(job)} />
            ))}
          </div>
        </Section>
      ) : null}

      {finished.length > 0 ? (
        <Section title={`Finished jobs (${finished.length})`}>
          <div className="space-y-3">
            {finished.slice(0, limit).map((job) => (
              <JobCard key={job.number} job={job} acting={acting === job.number} onAction={onJob(job)} />
            ))}
          </div>
        </Section>
      ) : null}

      {earlier.length > 0 ? (
        <Section title={`Earlier orders (${earlier.length})`}>
          <Card className="divide-y divide-paper-300/60 px-4 py-1">
            {earlier.slice(0, limit).map((order) => (
              <OrderRow key={order.id} order={order} oldSheets={data.oldSheets} />
            ))}
          </Card>
        </Section>
      ) : null}

      {Math.max(finished.length, earlier.length) > limit ? (
        <div className="text-center">
          <Button size="sm" onClick={() => setShowAll(true)}>
            Show all
          </Button>
        </div>
      ) : null}

      {wanted && newOrders.length + jobs.length + earlier.length === 0 ? (
        <Empty title={`No order matches “${search.trim()}”`} />
      ) : null}
    </div>
  );
}
