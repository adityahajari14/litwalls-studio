"use client";

import { useCallback, useEffect, useState } from "react";

import { Badge, Button, Card, Empty, Segmented } from "@/components/ui";
import type { PoolSummary } from "@/lib/orders/pool-plan";
import {
  countGroups,
  orderGroup,
  type ItemView,
  type OrderGroup,
  type OrderView,
  type OrdersPayload,
  type SheetView,
} from "@/lib/orders/view";

type Payload = OrdersPayload;

const ORDER_TONE = {
  waiting: "neutral",
  processing: "accent",
  done: "ok",
  partial: "warn",
  failed: "danger",
} as const;

const ORDER_LABEL = {
  waiting: "Waiting",
  processing: "Preparing",
  done: "Print files ready",
  partial: "Waiting for a sheet",
  failed: "Needs attention",
} as const;

const ITEM_LABEL = {
  waiting: "Waiting",
  processing: "Preparing",
  pooled: "Waiting for a sheet",
  done: "On Drive",
  failed: "Failed",
  later: "Not prepared yet",
} as const;

const ITEM_TONE = {
  waiting: "neutral",
  processing: "accent",
  pooled: "warn",
  done: "ok",
  failed: "danger",
  later: "neutral",
} as const;

type Filter = "all" | OrderGroup;

/** How many orders the list shows before "Show all". */
const PAGE = 25;

const KIND_LABEL = {
  poster: "Poster",
  split: "Split poster",
  "photo-set": "Photo prints",
  catalogue: "Catalogue poster",
} as const;

function placed(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function sheetName(number: number) {
  return String(number).padStart(4, "0");
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * The Orders screen: look for new orders, start or cancel preparing them, and
 * see what became of each.
 *
 * Nothing here runs by itself. "Check new orders" only reads Shopify; "Start
 * preparing" (for the list or one order) does the work, and the list then
 * updates as it goes on.
 */
export function OrdersPanel({ initial }: { initial: Payload }) {
  const [data, setData] = useState<Payload>(initial);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  /** The order whose button was just pressed, or "all" for the list's buttons. */
  const [acting, setActing] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/orders", { cache: "no-store" });
      if (response.ok) setData(await response.json());
    } catch {
      // Transient — the next tick tries again.
    }
  }, []);

  const [sheeting, setSheeting] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [showAll, setShowAll] = useState(false);

  const counts = countGroups(data.orders);
  // The filter follows the work: if nothing is left in it, show everything again.
  const active: Filter = filter !== "all" && counts[filter] === 0 ? "all" : filter;
  const visible = data.orders.filter((order) => active === "all" || orderGroup(order.status) === active);
  const shown = showAll ? visible : visible.slice(0, PAGE);

  const ready = data.orders.filter((order) => order.status === "waiting" && !order.active).length;
  const running = data.orders.filter((order) => order.active);
  const stopping = running.length > 0 && running.every((order) => order.stopping);

  const busy =
    data.sheetJob.running ||
    data.queue.running !== null ||
    data.queue.waiting > 0 ||
    data.orders.some((order) => order.status === "processing");

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, [busy, refresh]);

  async function check() {
    setChecking(true);
    setNotice(null);
    try {
      const response = await fetch("/api/orders/check", { method: "POST" });
      const body = await response.json();

      if (!response.ok || !body.ok) {
        setNotice({ tone: "error", text: body.error ?? "Could not reach Shopify." });
      } else if (body.found === 0 && body.ready === 0) {
        setNotice({ tone: "ok", text: "No orders with customer photos in the last 45 days." });
      } else if (body.ready > 0) {
        setNotice({
          tone: "ok",
          text: `${plural(body.added, "new order")}. ${plural(body.ready, "order")} ready to start.`,
        });
      } else {
        setNotice({
          tone: "ok",
          text: body.added > 0 ? `${plural(body.added, "new order")} found.` : "Nothing new. Everything has been looked at.",
        });
      }
      await refresh();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "Check failed." });
    } finally {
      setChecking(false);
    }
  }

  /** Start, cancel or retry: one order, or the whole list when `orderId` is left out. */
  async function act(action: "start" | "cancel" | "retry", orderId?: string) {
    setActing(orderId ?? "all");
    setNotice(null);
    try {
      const path = orderId ? `/api/orders/${orderId}/${action}` : `/api/orders/${action}`;
      const response = await fetch(path, { method: "POST" });
      const body = await response.json();
      if (!response.ok) setNotice({ tone: "error", text: body.error ?? `Could not ${action}.` });
      await refresh();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : `Could not ${action}.` });
    } finally {
      setActing(null);
    }
  }

  async function makeSheets(format?: string) {
    setSheeting(format ?? "all");
    setNotice(null);
    try {
      const response = await fetch("/api/orders/sheets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(format ? { format } : {}),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        setNotice({ tone: "error", text: body.error ?? "Could not start making sheets." });
      }
      await refresh();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "Could not start." });
    } finally {
      setSheeting(null);
    }
  }

  return (
    <div className="space-y-4">
      <Card className="flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div className="min-w-0 text-sm text-ink-600">
          <p>
            {stopping
              ? "Stopping after the current step…"
              : running.length > 0
                ? "Preparing print files…"
                : data.sheetJob.running
                  ? "Making sheets…"
                  : "Check for orders with customer photos, then start preparing them."}
          </p>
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
              Google Drive is not connected. Connect it in Settings before starting.
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={ready > 0 ? "secondary" : "primary"}
            onClick={check}
            disabled={checking}
          >
            {checking ? "Checking…" : "Check new orders"}
          </Button>
          {ready > 0 ? (
            <Button variant="primary" onClick={() => act("start")} disabled={acting === "all"}>
              Start preparing ({ready})
            </Button>
          ) : null}
          {running.length > 0 ? (
            <Button
              variant="danger"
              onClick={() => act("cancel")}
              disabled={stopping || acting === "all"}
            >
              {stopping ? "Stopping…" : "Cancel all"}
            </Button>
          ) : null}
        </div>
      </Card>

      <SheetsCard
        pool={data.pool}
        sheets={data.sheets}
        job={data.sheetJob}
        starting={sheeting}
        onMake={makeSheets}
      />

      {data.orders.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented<Filter>
            size="sm"
            value={active}
            onChange={(next) => {
              setFilter(next);
              setShowAll(false);
            }}
            options={[
              { value: "all", label: `All ${data.orders.length}` },
              { value: "attention", label: `Needs attention ${counts.attention}` },
              { value: "working", label: `To prepare ${counts.working}` },
              { value: "sheet", label: `Waiting for a sheet ${counts.sheet}` },
              { value: "done", label: `Done ${counts.done}` },
            ]}
          />
          {counts.attention > 0 && active !== "attention" ? (
            <button
              type="button"
              onClick={() => setFilter("attention")}
              className="text-xs font-medium text-danger-700 hover:underline"
            >
              {plural(counts.attention, "order")} need{counts.attention === 1 ? "s" : ""} a look
            </button>
          ) : null}
        </div>
      ) : null}

      {data.orders.length === 0 ? (
        <Empty title="No orders yet">
          Press Check new orders to look for orders with customer photos. Nothing is prepared until
          you press Start.
        </Empty>
      ) : (
        <>
          <ul className="space-y-3">
            {shown.map((order) => (
              <li key={order.id}>
                <OrderCard
                  order={order}
                  acting={acting === order.id}
                  onAction={(action) => act(action, order.id)}
                />
              </li>
            ))}
          </ul>
          {visible.length > shown.length ? (
            <div className="text-center">
              <Button size="sm" onClick={() => setShowAll(true)}>
                Show all {visible.length}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function OrderCard({
  order,
  acting,
  onAction,
}: {
  order: OrderView;
  acting: boolean;
  onAction: (action: "start" | "cancel" | "retry") => void;
}) {
  const queued = order.active && order.status === "waiting";

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-ink-900">{order.name}</h2>
            <Badge tone={ORDER_TONE[order.status]}>
              {order.stopping ? "Stopping" : queued ? "Queued" : ORDER_LABEL[order.status]}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-ink-500">Placed {placed(order.createdAt)}</p>
          {order.activity ? <p className="mt-1 text-xs text-accent-700">{order.activity}</p> : null}
        </div>

        <div className="flex items-center gap-2">
          {order.shopifyUrl ? (
            <a
              href={order.shopifyUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-accent-700 hover:underline"
            >
              Open in Shopify
            </a>
          ) : null}
          {order.driveUrl ? (
            <a
              href={order.driveUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-accent-700 hover:underline"
            >
              Open in Drive
            </a>
          ) : null}
          {order.active ? (
            <Button
              variant="danger"
              size="sm"
              onClick={() => onAction("cancel")}
              disabled={acting || order.stopping}
            >
              {order.stopping ? "Stopping…" : "Cancel"}
            </Button>
          ) : order.status === "waiting" ? (
            <Button variant="primary" size="sm" onClick={() => onAction("start")} disabled={acting}>
              {acting ? "Starting…" : "Start preparing"}
            </Button>
          ) : order.status === "failed" ? (
            <Button size="sm" onClick={() => onAction("retry")} disabled={acting}>
              {acting ? "Starting…" : "Retry"}
            </Button>
          ) : null}
        </div>
      </div>

      {order.error ? <p className="mt-2 text-xs text-danger-700">{order.error}</p> : null}

      <ul className="mt-3 divide-y divide-paper-300/60 border-t border-paper-300/60">
        {order.items.map((item) => (
          <ItemRow key={item.lineId} item={item} />
        ))}
      </ul>
    </Card>
  );
}

function ItemRow({ item }: { item: ItemView }) {
  return (
    <li className="py-2.5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="font-medium text-ink-800">{item.title}</span>
          <span className="ml-2 text-ink-500">
            {item.sizeLabel ? `${item.sizeLabel} · ` : ""}
            {KIND_LABEL[item.kind]}
            {item.quantity > 1 ? ` · ×${item.quantity}` : ""}
            {item.kind === "catalogue" ? "" : ` · ${plural(item.photoCount, "photo")}`}
          </span>
          {item.gift ? <Badge className="ml-2">Free gift</Badge> : null}
        </div>
        <div className="flex items-center gap-2">
          {item.folderUrl ? (
            <a
              href={item.folderUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-accent-700 hover:underline"
            >
              Open folder
            </a>
          ) : null}
          <Badge tone={ITEM_TONE[item.status]}>{ITEM_LABEL[item.status]}</Badge>
        </div>
      </div>

      {item.status === "pooled" ? (
        <p className="mt-1 text-xs text-ink-500">
          {item.sheets.length > 0
            ? `Some prints are on sheet ${item.sheets.map(sheetName).join(", ")}; the rest wait for Make sheets.`
            : "Prints are on Drive. They go on a sheet when you press Make sheets."}
        </p>
      ) : null}
      {item.status === "done" && item.sheets.length > 0 ? (
        <p className="mt-1 text-xs text-ink-500">
          On {item.sheets.length === 1 ? "sheet" : "sheets"} {item.sheets.map(sheetName).join(", ")}
        </p>
      ) : null}
      {item.note ? <p className="mt-1 text-xs text-ink-600">Customer note: {item.note}</p> : null}
      {item.error ? <p className="mt-1 text-xs text-danger-700">{item.error}</p> : null}
      {item.warnings.map((warning) => (
        <p key={warning} className="mt-1 text-xs text-warn-700">
          {warning}
        </p>
      ))}
      {item.files.length > 0 ? (
        <p className="mt-1 text-xs text-ink-500">{item.files.join(", ")}</p>
      ) : null}
    </li>
  );
}

function SheetsCard({
  pool,
  sheets,
  job,
  starting,
  onMake,
}: {
  pool: PoolSummary[];
  sheets: SheetView[];
  job: Payload["sheetJob"];
  starting: string | null;
  onMake: (format?: string) => void;
}) {
  if (pool.length === 0 && sheets.length === 0 && !job.running && !job.error) return null;

  const working = job.running || starting !== null;

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink-900">Sheets</h2>
          <p className="mt-0.5 text-xs text-ink-500">
            Retro and mini prints, true size with cut marks, several orders to an 11.5 × 17.5 in
            sheet. Order numbers are printed to the left of each print.
          </p>
        </div>
        {pool.length > 1 ? (
          <Button variant="primary" onClick={() => onMake()} disabled={working}>
            {working ? "Making sheets…" : "Make all sheets"}
          </Button>
        ) : null}
      </div>

      {job.activity ? <p className="mt-2 text-xs text-accent-700">{job.activity}</p> : null}
      {job.error ? <p className="mt-2 text-xs text-danger-700">{job.error}</p> : null}

      {pool.length > 0 ? (
        <ul className="mt-3 divide-y divide-paper-300/60 border-t border-paper-300/60">
          {pool.map((entry) => (
            <li key={entry.formatId} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm">
              <div className="min-w-0">
                <span className="font-medium text-ink-800">{entry.label}</span>
                <span className="ml-2 text-ink-500">
                  {plural(entry.prints, "print")} from {plural(entry.orders, "order")} ·{" "}
                  {sheetPlan(entry)}
                </span>
              </div>
              {pool.length === 1 ? (
                <Button variant="primary" size="sm" onClick={() => onMake(entry.formatId)} disabled={working}>
                  {working ? "Making…" : "Make sheets"}
                </Button>
              ) : (
                <Button size="sm" onClick={() => onMake(entry.formatId)} disabled={working}>
                  Make these
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 border-t border-paper-300/60 pt-3 text-xs text-ink-500">
          No prints are waiting for a sheet.
        </p>
      )}

      {sheets.length > 0 ? (
        <div className="mt-3 border-t border-paper-300/60 pt-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">Recent sheets</h3>
          <ul className="mt-2 space-y-2">
            {sheets.map((sheet) => (
              <li key={sheet.number} className="text-sm">
                <details>
                  <summary className="cursor-pointer text-ink-800">
                    Sheet {String(sheet.number).padStart(4, "0")} · {sheet.label} ·{" "}
                    {sheet.prints}/{sheet.capacity} prints · {placed(sheet.createdAt)}
                    {sheet.driveUrl ? (
                      <a
                        href={sheet.driveUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-2 text-xs font-medium text-accent-700 hover:underline"
                      >
                        Open in Drive
                      </a>
                    ) : null}
                  </summary>
                  <pre className="mt-2 overflow-x-auto rounded bg-paper-100 p-3 text-xs text-ink-700">
                    {sheet.packing}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

/** "1 full sheet and 5 left over", in words a person would say. */
function sheetPlan(entry: PoolSummary): string {
  const parts: string[] = [];
  if (entry.fullSheets > 0) parts.push(plural(entry.fullSheets, "full sheet"));
  if (entry.leftover > 0) {
    parts.push(
      entry.fullSheets > 0
        ? `${entry.leftover} left over for a partly filled one`
        : `not a full sheet yet (${entry.leftover} of ${entry.capacity})`,
    );
  }
  return parts.join(", ");
}
