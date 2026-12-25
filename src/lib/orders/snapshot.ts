import "server-only";

import { driveConnected } from "@/lib/drive/auth";
import { listPrintJobs, type PrintJob } from "@/lib/orders/job-store";
import { PIECES } from "@/lib/orders/pieces";
import { collectPrints } from "@/lib/orders/pool-plan";
import { listSheets } from "@/lib/orders/pool-store";
import { isActive, jobWork, ordersInJobs } from "@/lib/orders/process";
import { SHEET_LOOK } from "@/lib/orders/sheet-draw";
import { planSheets, roomLeft } from "@/lib/orders/sheet-layout";
import { sheetContents, sheetOrders } from "@/lib/orders/sheets";
import { listOrders } from "@/lib/orders/store";
import type { StudioOrder } from "@/lib/orders/types";
import {
  jobState,
  viewOrder,
  type JobView,
  type OrdersPayload,
  type SheetView,
} from "@/lib/orders/view";

/** Shopify admin's orders address for this store, or undefined if the store is not configured. */
function adminOrdersUrl(): string | undefined {
  const handle = process.env.SHOPIFY_STORE_DOMAIN?.trim().replace(/\.myshopify\.com$/i, "");
  return handle && /^[a-z0-9-]+$/i.test(handle)
    ? `https://admin.shopify.com/store/${handle}/orders`
    : undefined;
}

/** The sheets a prepared job would get if they were made now. */
function plannedSheets(orders: StudioOrder[]): Omit<SheetView, "page">[] {
  return planSheets(collectPrints(orders)).map((sheet) => {
    const room = roomLeft(sheet)
      .map(({ piece, count }) => `${count} × ${PIECES[piece].label}`)
      .join(" or ");
    return {
      paper: sheet.paper,
      contents: sheetContents(sheet),
      orders: sheetOrders(sheet),
      ...(room ? { room } : {}),
    };
  });
}

/** Which page of its paper's PDF each sheet is. */
function numbered(sheets: Omit<SheetView, "page">[]): SheetView[] {
  return sheets.map((sheet, index) => ({
    ...sheet,
    page: sheets.slice(0, index + 1).filter((other) => other.paper === sheet.paper).length,
  }));
}

function viewJob(job: PrintJob, orders: StudioOrder[]): JobView {
  const work = jobWork(job.number);
  const state = jobState(job, orders.map((order) => order.status), work);
  const items = orders.flatMap((order) => order.items);
  const running = orders.find((order) => isActive(order.id));
  const activity =
    work?.activity ?? (running?.activity ? `${running.name}: ${running.activity}` : undefined);

  return {
    number: job.number,
    createdAt: job.createdAt,
    state,
    ...(activity && state !== "queued" ? { activity } : {}),
    ...(job.error ? { error: job.error } : {}),
    prepared: items.filter((item) => item.status === "pooled" || item.status === "done").length,
    items: items.length,
    orders: orders.map((order) => viewOrder(order, isActive(order.id), adminOrdersUrl())),
    sheets: numbered(
      job.sheets?.map(({ paper, contents, orders: names }) => ({ paper, contents, orders: names })) ??
        (state === "ready" ? plannedSheets(orders) : []),
    ),
    pdfs: (job.pdfs ?? []).map(({ paper, pages, bytes }) => ({ paper, pages, bytes })),
    ...(job.sheetsAt ? { sheetsAt: job.sheetsAt } : {}),
    version: job.sheetsAt ?? `${SHEET_LOOK}-${Math.max(0, ...orders.map((order) => order.updatedAt))}`,
  };
}

/** What the Orders screen shows right now: read by the page and by its polling. */
export async function ordersSnapshot(): Promise<OrdersPayload> {
  const [orders, jobs, connected, sheets] = await Promise.all([
    listOrders(),
    listPrintJobs(),
    driveConnected(),
    listSheets(),
  ]);

  const byId = new Map(orders.map((order) => [order.id, order]));
  const taken = ordersInJobs(jobs);
  const loose = orders.filter((order) => !taken.has(order.id));
  const view = (order: StudioOrder) => viewOrder(order, isActive(order.id), adminOrdersUrl());

  return {
    driveConnected: connected,
    newOrders: loose.filter((order) => order.status !== "done").map(view),
    jobs: jobs
      .filter((job) => !job.cancelled)
      .map((job) =>
        viewJob(
          job,
          job.orderIds.flatMap((id) => byId.get(id) ?? []),
        ),
      ),
    earlier: loose.filter((order) => order.status === "done").map(view),
    oldSheets: Object.fromEntries(
      sheets.flatMap((sheet) => (sheet.driveUrl ? [[sheet.number, sheet.driveUrl]] : [])),
    ),
  };
}
