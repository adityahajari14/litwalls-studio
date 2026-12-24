import { PIECES, type PieceId } from "@/lib/orders/pieces";
import type { OrderItem, PoolPrint, StudioOrder } from "@/lib/orders/types";
import { PANEL_COUNT } from "@/lib/print/split";

/**
 * The prints waiting for a sheet. Pure: it reads orders, nothing else.
 *
 * A print is waiting while its item is `pooled` and some of its copies are not
 * on a sheet yet. Each waiting copy is one entry.
 */

export type PrintEntry = {
  piece: PieceId;
  orderId: string;
  /** "#1012". */
  orderName: string;
  /** Printed beside the piece: "#1012", or "#1012 2/3" for a split panel. */
  label: string;
  /** For the packing list and file names. */
  title: string;
  /** For a split panel: which one, from 1. */
  panel?: number;
  /** The pooled file, relative to the pool folder. */
  file: string;
};

/** What a pooled print is on a sheet. Null for a record that does not say. */
export function pieceOf(item: OrderItem, print: PoolPrint): PieceId | null {
  const piece = print.piece ?? item.format ?? null;
  return piece && piece in PIECES ? piece : null;
}

/** Every waiting copy, oldest order first, an order's prints in line order. */
export function collectPrints(orders: StudioOrder[]): PrintEntry[] {
  const entries: PrintEntry[] = [];

  for (const order of [...orders].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    for (const item of order.items) {
      if (item.status !== "pooled") continue;
      const prints = item.prints ?? [];
      const most = Math.max(0, ...prints.map((print) => print.copies));

      // Copy by copy, so each set (three panels, ten photos) comes out together.
      for (let copy = 0; copy < most; copy += 1) {
        for (const print of prints) {
          const piece = pieceOf(item, print);
          if (!piece || copy < print.sheeted || copy >= print.copies) continue;
          const panel = piece.endsWith("-panel") ? print.index + 1 : undefined;
          entries.push({
            piece,
            orderId: order.id,
            orderName: order.name,
            label: panel ? `${order.name} ${panel}/${PANEL_COUNT}` : order.name,
            title: item.title,
            ...(panel ? { panel } : {}),
            file: print.file,
          });
        }
      }
    }
  }

  return entries;
}
