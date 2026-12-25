import { driveFolderUrl } from "@/lib/drive/naming";
import type { PaperId } from "@/lib/orders/pieces";
import type { ItemStatus, OrderItemKind, OrderStatus, StudioOrder } from "@/lib/orders/types";

/**
 * What the Orders screen is given: the stored order, minus the customers'
 * file links, with a stopped job reported as one.
 *
 * Pure and free of server-only imports, so the screen can share its types.
 */

export type ItemView = {
  lineId: string;
  title: string;
  kind: OrderItemKind;
  sizeLabel: string;
  quantity: number;
  gift: boolean;
  /** Sold without its white border. */
  borderless: boolean;
  note?: string;
  photoCount: number;
  status: ItemStatus;
  error?: string;
  /** Its job prints without it, for this reason. */
  leftOut?: string;
  warnings: string[];
  files: string[];
  /** The item's own Drive folder. */
  folderUrl?: string;
  /** From before jobs: the sheets its prints went on. */
  sheets: number[];
};

export type OrderView = {
  id: string;
  name: string;
  createdAt: string;
  status: OrderStatus;
  activity?: string;
  error?: string;
  driveUrl?: string;
  /** The order's page in Shopify admin. */
  shopifyUrl?: string;
  markedInShopify: boolean;
  /** Being prepared right now. */
  active: boolean;
  items: ItemView[];
};

/** A processing order nobody is working on was cut off (Studio closed or restarted). */
export const INTERRUPTED =
  "Studio stopped before this order finished. It carries on where it left off.";

export function viewOrder(
  order: StudioOrder,
  active: boolean,
  /** Shopify admin's orders address, without the order id: lets the screen link to the order. */
  adminOrdersUrl?: string,
): OrderView {
  const stopped = order.status === "processing" && !active;

  return {
    id: order.id,
    name: order.name,
    createdAt: order.createdAt,
    status: stopped ? "waiting" : order.status,
    ...(stopped || !order.activity ? {} : { activity: order.activity }),
    ...(stopped ? { error: INTERRUPTED } : order.error ? { error: order.error } : {}),
    ...(order.driveUrl ? { driveUrl: order.driveUrl } : {}),
    ...(adminOrdersUrl ? { shopifyUrl: `${adminOrdersUrl}/${order.id}` } : {}),
    markedInShopify: order.markedInShopify,
    active,
    items: order.items.map((item) => ({
      lineId: item.lineId,
      title: item.title,
      kind: item.kind,
      sizeLabel: item.sizeLabel,
      quantity: item.quantity,
      gift: item.gift,
      borderless: item.borderless ?? false,
      ...(item.note ? { note: item.note } : {}),
      photoCount: item.photos.length,
      status: stopped && item.status === "processing" ? "waiting" : item.status,
      ...(item.error ? { error: item.error } : {}),
      ...(item.leftOut === undefined ? {} : { leftOut: item.leftOut }),
      warnings: item.warnings,
      files: item.files,
      ...(item.folderId ? { folderUrl: driveFolderUrl(item.folderId) } : {}),
      sheets: item.sheets ?? [],
    })),
  };
}

/* -------------------------------------------------------------------- jobs */

/**
 * Where a job stands. Worked out each time from its orders, its sheets and what
 * the worker is doing, never stored, so it cannot disagree with them.
 *
 *   queued     in line behind another job
 *   preparing  its orders are being prepared
 *   stopping   cancelled, finishing the step it was on
 *   attention  something failed and needs a Retry or a decision
 *   stopped    unfinished with nobody working on it: Studio was closed
 *   ready      every print is made; its sheets can be made
 *   making     its sheets are being made
 *   done       its sheets are made and its orders marked in Shopify
 */
export type JobState =
  | "queued"
  | "preparing"
  | "stopping"
  | "attention"
  | "stopped"
  | "ready"
  | "making"
  | "done";

export function jobState(
  job: { sheetsAt?: string; error?: string },
  orders: OrderStatus[],
  work: { running: boolean; sheets: boolean; stopping: boolean } | null,
): JobState {
  if (work) {
    if (work.stopping) return "stopping";
    if (!work.running) return "queued";
    return work.sheets ? "making" : "preparing";
  }
  if (orders.every((status) => status === "done")) return "done";
  if (job.sheetsAt || job.error || orders.includes("failed")) return "attention";
  if (orders.some((status) => status === "waiting" || status === "processing")) return "stopped";
  return "ready";
}

export type SheetView = {
  paper: PaperId;
  /** Its page in that paper's PDF, from 1. */
  page: number;
  /** "2 × A4". */
  contents: string;
  orders: string[];
  /** What else would fit, before the sheets are made: "1 × A4 or 2 × A5". */
  room?: string;
};

export type JobView = {
  number: number;
  createdAt: string;
  state: JobState;
  activity?: string;
  error?: string;
  /** Items prepared, of all the items in its orders. */
  prepared: number;
  items: number;
  orders: OrderView[];
  /** The planned sheets once it is ready, the real ones once they are made. */
  sheets: SheetView[];
  /** When its sheets were made. */
  sheetsAt?: string;
  /** What can be downloaded then: a PDF for each paper size. */
  pdfs: { paper: PaperId; pages: number; bytes: number }[];
  /** Changes whenever the pictures of its sheets may have. */
  version: string;
};

/** Everything the Orders screen shows, in one piece. */
export type OrdersPayload = {
  driveConnected: boolean;
  /** Orders that can go in a job. */
  newOrders: OrderView[];
  /** Newest first. */
  jobs: JobView[];
  /** Orders finished before there were jobs. */
  earlier: OrderView[];
  /** Drive links of the sheets from before jobs, by number. */
  oldSheets: Record<number, string>;
};
