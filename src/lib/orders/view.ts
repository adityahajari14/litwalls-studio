import { driveFolderUrl } from "@/lib/drive/naming";
import type { PoolSummary } from "@/lib/orders/pool-plan";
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
  note?: string;
  photoCount: number;
  status: ItemStatus;
  error?: string;
  warnings: string[];
  files: string[];
  /** The item's own Drive folder. */
  folderUrl?: string;
  /** For a photo set: the sheets its prints went on. */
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
  /** Queued or being prepared right now. */
  active: boolean;
  /** Cancelled, and finishing the step it was on. */
  stopping: boolean;
  items: ItemView[];
};

/**
 * Where an order stands, in the four groups the screen filters by.
 *
 *   attention  something failed and needs a look or a Retry
 *   working    waiting its turn, or being prepared now
 *   sheet      prepared, waiting for its prints to go on a sheet
 *   done       every print is final and the order is marked in Shopify
 */
export type OrderGroup = "attention" | "working" | "sheet" | "done";

export function orderGroup(status: OrderStatus): OrderGroup {
  if (status === "failed") return "attention";
  if (status === "done") return "done";
  if (status === "partial") return "sheet";
  return "working";
}

export function countGroups(orders: { status: OrderStatus }[]): Record<OrderGroup, number> {
  const counts: Record<OrderGroup, number> = { attention: 0, working: 0, sheet: 0, done: 0 };
  for (const order of orders) counts[orderGroup(order.status)] += 1;
  return counts;
}

/** A processing order nobody is working on was cut off (Studio closed or restarted). */
export const INTERRUPTED =
  "Studio stopped before this order finished. Press Retry to carry on where it left off.";

export function viewOrder(
  order: StudioOrder,
  active: boolean,
  /** Shopify admin's orders address, without the order id: lets the screen link to the order. */
  adminOrdersUrl?: string,
  stopping = false,
): OrderView {
  const stopped = order.status === "processing" && !active;

  return {
    id: order.id,
    name: order.name,
    createdAt: order.createdAt,
    status: stopped ? "failed" : order.status,
    ...(stopped || !order.activity ? {} : { activity: order.activity }),
    ...(stopped ? { error: INTERRUPTED } : order.error ? { error: order.error } : {}),
    ...(order.driveUrl ? { driveUrl: order.driveUrl } : {}),
    ...(adminOrdersUrl ? { shopifyUrl: `${adminOrdersUrl}/${order.id}` } : {}),
    markedInShopify: order.markedInShopify,
    active,
    stopping,
    items: order.items.map((item) => ({
      lineId: item.lineId,
      title: item.title,
      kind: item.kind,
      sizeLabel: item.sizeLabel,
      quantity: item.quantity,
      gift: item.gift,
      ...(item.note ? { note: item.note } : {}),
      photoCount: item.photos.length,
      status: stopped && item.status === "processing" ? "failed" : item.status,
      ...(item.error ? { error: item.error } : {}),
      warnings: item.warnings,
      files: item.files,
      ...(item.folderId ? { folderUrl: driveFolderUrl(item.folderId) } : {}),
      sheets: item.sheets ?? [],
    })),
  };
}

/** One finished sheet, as the screen shows it. */
export type SheetView = {
  number: number;
  label: string;
  fileName: string;
  createdAt: string;
  prints: number;
  capacity: number;
  orders: { name: string; prints: number }[];
  packing: string;
  driveUrl?: string;
};

/** Everything the Orders screen shows, in one piece. */
export type OrdersPayload = {
  driveConnected: boolean;
  queue: { running: string | null; waiting: number };
  orders: OrderView[];
  /** Prints waiting for a sheet, per print type. */
  pool: PoolSummary[];
  sheetJob: { running: boolean; activity?: string; error?: string; made?: number };
  /** The most recent sheets, newest first. */
  sheets: SheetView[];
};
