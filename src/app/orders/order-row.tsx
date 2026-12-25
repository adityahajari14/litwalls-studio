import type { ReactNode } from "react";

import { Badge, Button } from "@/components/ui";
import type { ItemView, OrderView } from "@/lib/orders/view";

/** One order and its items, as shown in New orders, in a job and in the old list. */

const ITEM_LABEL = {
  waiting: "Waiting",
  processing: "Preparing",
  pooled: "Print ready",
  done: "Done",
  failed: "Failed",
  later: "Not prepared yet",
} as const;

const ITEM_TONE = {
  waiting: "neutral",
  processing: "accent",
  pooled: "ok",
  done: "ok",
  failed: "danger",
  later: "neutral",
} as const;

const KIND_LABEL = {
  poster: "Poster",
  split: "Split poster",
  "photo-set": "Photo prints",
  catalogue: "Catalogue poster",
} as const;

/** The language is fixed: the server's and the browser's own can differ, and the page must match. */
export function when(iso: string) {
  return new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

const LINK = "text-xs font-medium text-accent-700 hover:underline";

function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={LINK}>
      {children}
    </a>
  );
}

export function OrderRow({
  order,
  lead,
  badge,
  actions,
  open = false,
  onSkip,
  oldSheets = {},
}: {
  order: OrderView;
  /** Before the order number, e.g. a tick box. */
  lead?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  /** Show the items without having to open them. */
  open?: boolean;
  /** Offered on each failed item when given. */
  onSkip?: (item: ItemView) => void;
  oldSheets?: Record<number, string>;
}) {
  /** Something in the list the user should not miss. */
  const flagged = order.items.some((item) => item.status === "failed" || item.leftOut !== undefined);

  return (
    <div className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {lead}
          <span className="font-semibold text-ink-900">{order.name}</span>
          {badge}
          <span className="text-xs text-ink-500">
            {plural(order.items.length, "item")} · placed {when(order.createdAt)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {order.shopifyUrl ? <OutLink href={order.shopifyUrl}>Shopify</OutLink> : null}
          {order.driveUrl ? <OutLink href={order.driveUrl}>Drive</OutLink> : null}
          {actions}
        </div>
      </div>

      {order.activity ? <p className="mt-1 text-xs text-accent-700">{order.activity}</p> : null}
      {order.error ? <p className="mt-1 text-xs text-danger-700">{order.error}</p> : null}

      {/* Keyed so an order that gets a problem opens itself. */}
      <details key={flagged ? "flagged" : "fine"} open={open || flagged} className="mt-1">
        <summary className="cursor-pointer text-xs text-ink-500 hover:text-ink-800">Items</summary>
        <ul className="mt-1 divide-y divide-paper-300/60">
          {order.items.map((item) => (
            <ItemRow key={item.lineId} item={item} onSkip={onSkip} oldSheets={oldSheets} />
          ))}
        </ul>
      </details>
    </div>
  );
}

function ItemRow({
  item,
  onSkip,
  oldSheets,
}: {
  item: ItemView;
  onSkip?: (item: ItemView) => void;
  oldSheets: Record<number, string>;
}) {
  return (
    <li className="py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="font-medium text-ink-800">{item.title}</span>
          <span className="ml-2 text-ink-500">
            {item.sizeLabel ? `${item.sizeLabel} · ` : ""}
            {KIND_LABEL[item.kind]}
            {item.quantity > 1 ? ` · ×${item.quantity}` : ""}
            {item.kind === "catalogue" ? "" : ` · ${plural(item.photoCount, "photo")}`}
          </span>
          {item.borderless ? <Badge className="ml-2">No border</Badge> : null}
          {item.gift ? <Badge className="ml-2">Free gift</Badge> : null}
        </div>
        <div className="flex items-center gap-3">
          {item.folderUrl ? <OutLink href={item.folderUrl}>Open folder</OutLink> : null}
          {item.leftOut === undefined ? (
            <Badge tone={ITEM_TONE[item.status]}>{ITEM_LABEL[item.status]}</Badge>
          ) : (
            <Badge tone="warn">Left out</Badge>
          )}
        </div>
      </div>

      {item.sheets.length > 0 ? (
        <p className="mt-1 text-xs text-ink-500">
          On {item.sheets.length === 1 ? "sheet" : "sheets"}{" "}
          {item.sheets.map((number, index) => (
            <span key={number}>
              {index > 0 ? ", " : ""}
              {oldSheets[number] ? (
                <OutLink href={oldSheets[number]}>{String(number).padStart(4, "0")}</OutLink>
              ) : (
                String(number).padStart(4, "0")
              )}
            </span>
          ))}
        </p>
      ) : null}
      {item.note ? <p className="mt-1 text-xs text-ink-600">Customer note: {item.note}</p> : null}
      {item.error ? <p className="mt-1 text-xs text-danger-700">{item.error}</p> : null}
      {item.leftOut === undefined ? null : (
        <p className="mt-1 text-xs text-warn-700">Not printed in this job. {item.leftOut}</p>
      )}
      {item.warnings.map((warning) => (
        <p key={warning} className="mt-1 text-xs text-warn-700">
          {warning}
        </p>
      ))}
      {item.status === "failed" && onSkip ? (
        <Button size="sm" className="mt-2" onClick={() => onSkip(item)}>
          Print without this item
        </Button>
      ) : null}
    </li>
  );
}
