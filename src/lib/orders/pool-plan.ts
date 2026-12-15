import {
  PHOTO_FORMAT_IDS,
  PHOTO_FORMATS,
  type PhotoFormatId,
} from "@/lib/orders/photo-formats";
import { sheetGrid, type PoolCell } from "@/lib/orders/sheet-layout";
import type { StudioOrder } from "@/lib/orders/types";

/**
 * What is waiting for a sheet. Pure: it reads orders, nothing else.
 *
 * A print is waiting while its item is `pooled` and some of its copies are not
 * yet on an uploaded sheet. Each waiting copy is one cell on a future sheet.
 */

/** Where a waiting print is: enough to find it again and mark it sheeted. */
export type PoolRef = { orderId: string; itemIndex: number; printIndex: number };

export type PoolEntry = { cell: PoolCell; ref: PoolRef; file: string };

export function printKey(ref: PoolRef): string {
  return `${ref.orderId}:${ref.itemIndex}:${ref.printIndex}`;
}

/** Every waiting copy, by print type, oldest orders first. */
export function collectPool(orders: StudioOrder[]): Map<PhotoFormatId, PoolEntry[]> {
  const oldestFirst = [...orders].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const pool = new Map<PhotoFormatId, PoolEntry[]>();

  oldestFirst.forEach((order, orderRank) => {
    order.items.forEach((item, itemIndex) => {
      if (item.status !== "pooled" || !item.format) return;

      for (const [printIndex, print] of (item.prints ?? []).entries()) {
        const ref: PoolRef = { orderId: order.id, itemIndex, printIndex };
        for (let copy = print.sheeted; copy < print.copies; copy += 1) {
          const entries = pool.get(item.format) ?? [];
          entries.push({
            cell: {
              orderId: order.id,
              orderName: order.name,
              orderRank,
              photo: print.index,
              printKey: printKey(ref),
            },
            ref,
            file: print.file,
          });
          pool.set(item.format, entries);
        }
      }
    });
  });

  return pool;
}

export type PoolSummary = {
  formatId: PhotoFormatId;
  label: string;
  /** Prints waiting, counting each copy. */
  prints: number;
  /** How many different orders they belong to. */
  orders: number;
  /** Prints on one sheet. */
  capacity: number;
  /** Sheets that would be completely full. */
  fullSheets: number;
  /** Prints left over for one more, partly filled, sheet. */
  leftover: number;
};

/** The waiting prints per type, for the Sheets panel. Types with nothing waiting are left out. */
export function summarisePool(orders: StudioOrder[]): PoolSummary[] {
  const pool = collectPool(orders);

  return PHOTO_FORMAT_IDS.flatMap((formatId) => {
    const entries = pool.get(formatId);
    if (!entries || entries.length === 0) return [];

    const capacity = sheetGrid(formatId).capacity;
    return [
      {
        formatId,
        label: PHOTO_FORMATS[formatId].label,
        prints: entries.length,
        orders: new Set(entries.map((entry) => entry.cell.orderId)).size,
        capacity,
        fullSheets: Math.floor(entries.length / capacity),
        leftover: entries.length % capacity,
      },
    ];
  });
}
