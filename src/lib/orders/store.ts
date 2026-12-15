import "server-only";

import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { StudioOrder } from "@/lib/orders/types";
import { ensureDir, WORKSPACE, writeJsonAtomic } from "@/lib/pipeline/paths";

/**
 * One JSON file per order under workspace/orders/<id>/order.json.
 *
 * Same approach as the batch store: a file per entity means two orders never
 * share a write, and the state can be read and fixed by hand. The directory
 * also holds the order's working files while it is being prepared.
 */

export const ORDERS_DIR = join(WORKSPACE, "orders");

/** Shopify order ids are digits; anything else is not an id of ours. */
function safeOrderId(id: string): string {
  if (!/^\d{1,20}$/.test(id)) throw new Error(`Unsafe order id: ${JSON.stringify(id)}`);
  return id;
}

export function orderDir(id: string): string {
  return join(ORDERS_DIR, safeOrderId(id));
}

function orderFile(id: string): string {
  return join(orderDir(id), "order.json");
}

export async function readOrder(id: string): Promise<StudioOrder | null> {
  try {
    return JSON.parse(await readFile(orderFile(id), "utf8")) as StudioOrder;
  } catch {
    return null;
  }
}

export async function writeOrder(order: StudioOrder): Promise<void> {
  await ensureDir(orderDir(order.id));
  await writeJsonAtomic(orderFile(order.id), { ...order, updatedAt: Date.now() });
}

/** Every order Studio knows about, newest first. */
export async function listOrders(): Promise<StudioOrder[]> {
  let names: string[];
  try {
    names = await readdir(ORDERS_DIR);
  } catch {
    return [];
  }

  const orders = await Promise.all(
    names.filter((name) => /^\d+$/.test(name)).map((name) => readOrder(name)),
  );

  return orders
    .filter((order): order is StudioOrder => order !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Delete an order's working files, keeping its record. */
export async function clearWorkFiles(id: string): Promise<void> {
  await rm(join(orderDir(id), "work"), { recursive: true, force: true }).catch(() => undefined);
}
