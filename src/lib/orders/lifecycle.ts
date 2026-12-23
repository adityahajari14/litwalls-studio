import "server-only";

import { ensureFolder } from "@/lib/drive/files";
import { markOrderReady } from "@/lib/orders/shopify";
import { writeOrder } from "@/lib/orders/store";
import type { StudioOrder } from "@/lib/orders/types";

/**
 * The bits of an order's life that both the order worker and the sheet maker
 * need: saving it, finding the Drive root, and deciding what state it is in
 * once an item or a sheet has finished.
 */

const ORDERS_ROOT_NAME = "Litwalls Orders";

/** The Drive folder every order folder sits in. */
export async function ordersRoot(): Promise<string> {
  const configured = process.env.GOOGLE_DRIVE_ORDERS_FOLDER_ID?.trim();
  if (configured) return configured;

  const root = await ensureFolder(ORDERS_ROOT_NAME, "root");
  if (!root.ok) throw new Error(root.error);
  return root.value;
}

export async function save(
  order: StudioOrder,
  patch: Partial<StudioOrder> = {},
): Promise<StudioOrder> {
  Object.assign(order, patch);
  await writeOrder(order);
  return order;
}

/**
 * Work out the order's state from its items, and mark it in Shopify once it is whole.
 *
 * "Whole" means every print is final: a photo set's prints only count once they
 * are on an uploaded sheet, so an order with prints still in the pool stays
 * `partial` and is not tagged.
 */
export async function finishOrder(order: StudioOrder): Promise<void> {
  const failed = order.items.some((item) => item.status === "failed");
  const waiting = order.items.some((item) => item.status === "pooled" || item.status === "later");

  if (failed) {
    await save(order, { status: "failed", activity: undefined, startedAt: undefined });
    return;
  }
  // Lines not prepared yet: a cancelled order whose photo prints have since gone
  // on a sheet. It must not be called ready.
  if (order.items.some((item) => item.status === "waiting")) {
    await save(order, { status: "waiting", activity: undefined, startedAt: undefined });
    return;
  }
  if (waiting) {
    await save(order, { status: "partial", activity: undefined, startedAt: undefined });
    return;
  }

  try {
    await save(order, { activity: "Marking the order in Shopify" });
    await markOrderReady(order.id, order.driveFolderId!);
    await save(order, {
      status: "done",
      markedInShopify: true,
      error: undefined,
      activity: undefined,
      startedAt: undefined,
    });
  } catch (cause) {
    await save(order, {
      status: "failed",
      markedInShopify: false,
      activity: undefined,
      startedAt: undefined,
      error: `The print files are on Drive, but Shopify could not be updated: ${
        cause instanceof Error ? cause.message : String(cause)
      }. Retry to try again.`,
    });
  }
}
