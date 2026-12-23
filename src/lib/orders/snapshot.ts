import "server-only";

import { driveConnected } from "@/lib/drive/auth";
import { PHOTO_FORMATS } from "@/lib/orders/photo-formats";
import { summarisePool } from "@/lib/orders/pool-plan";
import { listSheets } from "@/lib/orders/pool-store";
import { isActive, isStopping, queueStatus } from "@/lib/orders/process";
import { sheetJobState } from "@/lib/orders/sheets";
import { listOrders } from "@/lib/orders/store";
import { viewOrder, type OrdersPayload } from "@/lib/orders/view";

/** Shopify admin's orders address for this store, or undefined if the store is not configured. */
function adminOrdersUrl(): string | undefined {
  const handle = process.env.SHOPIFY_STORE_DOMAIN?.trim().replace(/\.myshopify\.com$/i, "");
  return handle && /^[a-z0-9-]+$/i.test(handle)
    ? `https://admin.shopify.com/store/${handle}/orders`
    : undefined;
}

/** How many sheets the screen lists. */
const RECENT_SHEETS = 10;

/** What the Orders screen shows right now: read by the page and by its polling. */
export async function ordersSnapshot(): Promise<OrdersPayload> {
  const [orders, connected, sheets] = await Promise.all([
    listOrders(),
    driveConnected(),
    listSheets(),
  ]);

  return {
    driveConnected: connected,
    queue: queueStatus(),
    orders: orders.map((order) =>
      viewOrder(order, isActive(order.id), adminOrdersUrl(), isStopping(order.id)),
    ),
    pool: summarisePool(orders),
    sheetJob: { ...sheetJobState() },
    sheets: sheets.slice(0, RECENT_SHEETS).map((sheet) => ({
      number: sheet.number,
      label: PHOTO_FORMATS[sheet.formatId]?.label ?? sheet.formatId,
      fileName: sheet.fileName,
      createdAt: sheet.createdAt,
      prints: sheet.prints,
      capacity: sheet.capacity,
      orders: sheet.orders,
      packing: sheet.packing,
      ...(sheet.driveUrl ? { driveUrl: sheet.driveUrl } : {}),
    })),
  };
}
