import "server-only";

import { existsSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { driveConnected } from "@/lib/drive/auth";
import {
  downloadFile,
  ensureFolder,
  ensureShortcut,
  findFile,
  listFolderFiles,
  uploadFile,
} from "@/lib/drive/files";
import { driveFolderUrl, safeFolderName } from "@/lib/drive/naming";
import { downloadArtwork } from "@/lib/orders/download";
import { numericId, orderItems, panelOf, printFilesFor } from "@/lib/orders/extract";
import {
  listPrintJobs,
  printJobFiles,
  printJobPreviews,
  readPrintJob,
  updatePrintJob,
  withPrintJobs,
  writePrintJob,
  type PrintJob,
} from "@/lib/orders/job-store";
import { finishOrder, ordersRoot, save } from "@/lib/orders/lifecycle";
import { PHOTO_FORMATS, photoFormatFor } from "@/lib/orders/photo-formats";
import { posterPieceId } from "@/lib/orders/pieces";
import { deletePooled, poolAbsolutePath, poolRelativePath } from "@/lib/orders/pool-store";
import { poolPoster, writeThumb } from "@/lib/orders/print-files";
import { renderOrderPhoto, renderPhotoPrint } from "@/lib/orders/render";
import { makeJobSheets } from "@/lib/orders/sheets";
import { fetchRecentOrders, ordersMarkedReady } from "@/lib/orders/shopify";
import { fileOrderUploads } from "@/lib/orders/shopify-files";
import {
  clearWorkFiles,
  listOrders,
  orderDir,
  readOrder,
  writeOrder,
} from "@/lib/orders/store";
import {
  DONE_TAG,
  type ItemStatus,
  type OrderItem,
  type OrderStatus,
  type PoolPrint,
  type StudioOrder,
} from "@/lib/orders/types";
import { ensureDir } from "@/lib/pipeline/paths";

/**
 * Checking for orders, and preparing them in jobs.
 *
 * Nothing here runs by itself. `checkNewOrders` ("Check new orders") reads
 * Shopify and records the orders it has not seen. `createPrintJob` ("Start job")
 * puts chosen orders in a job and hands it to a single worker, which prepares
 * one job, and one order, at a time (the upscaler uses the one GPU, so more at
 * once would only queue). `requestSheets` ("Make sheets") puts a prepared job's
 * prints on sheets.
 */

/**
 * What the worker's queue holds:
 *   job:7       prepare the orders of job 7
 *   sheets:7    make the sheets of job 7
 *   <digits>    one order with no job (catching an old order up)
 */
type Queue = {
  waiting: string[];
  running: string | null;
  draining: boolean;
  /** The order being prepared right now. */
  runningOrder?: string | null;
  /** What the sheet maker is doing. */
  activity?: string;
  /** Set once someone has asked for the running job to stop. */
  cancelling?: string | null;
};

const holder = globalThis as typeof globalThis & { __litwallsOrderQueue?: Queue };

/** Held on globalThis so a hot reload does not start a second worker. */
function queue(): Queue {
  holder.__litwallsOrderQueue ??= { waiting: [], running: null, draining: false };
  return holder.__litwallsOrderQueue;
}

const JOB = "job:";
const SHEETS = "sheets:";

/** Whether this process is preparing the order, or about to without a job. */
export function isActive(orderId: string): boolean {
  const state = queue();
  return state.runningOrder === orderId || state.running === orderId || state.waiting.includes(orderId);
}

export type JobWork = {
  /** The worker is on it now. */
  running: boolean;
  /** It is in line. */
  queued: boolean;
  /** Which half: preparing its orders, or making its sheets. */
  sheets: boolean;
  stopping: boolean;
  activity?: string;
};

/** What the worker is doing about a job, or null when nothing. */
export function jobWork(number: number): JobWork | null {
  const state = queue();
  const tokens = [`${JOB}${number}`, `${SHEETS}${number}`];
  const running = state.running !== null && tokens.includes(state.running);
  const queued = state.waiting.some((token) => tokens.includes(token));
  if (!running && !queued) return null;
  return {
    running,
    queued,
    sheets: running ? state.running === tokens[1] : !state.waiting.includes(tokens[0]),
    stopping: running && state.cancelling === state.running,
    ...(running && state.activity ? { activity: state.activity } : {}),
  };
}

/** Thrown between steps to abandon a cancelled order. Not a failure. */
class OrderCancelled extends Error {}

function cancelled(): boolean {
  const state = queue();
  return state.running !== null && state.cancelling === state.running;
}

function stopIfCancelled(): void {
  if (cancelled()) throw new OrderCancelled();
}

/** Start the next step of an order, unless it has been cancelled. */
async function step(order: StudioOrder, activity: string): Promise<void> {
  stopIfCancelled();
  await save(order, { activity });
}

/** Put a cancelled order back to waiting, so it can be started again. */
async function park(order: StudioOrder): Promise<void> {
  await save(order, {
    status: "waiting",
    activity: undefined,
    startedAt: undefined,
    error: undefined,
  });
}

function enqueue(token: string): void {
  const state = queue();
  if (state.waiting.includes(token)) return;
  state.waiting.push(token);
  void drain();
}

async function drain(): Promise<void> {
  const state = queue();
  if (state.draining) return;
  state.draining = true;

  try {
    while (state.waiting.length > 0) {
      const next = state.waiting.shift()!;
      state.running = next;
      try {
        if (next.startsWith(JOB)) await runJob(Number(next.slice(JOB.length)));
        else if (next.startsWith(SHEETS)) await runSheets(Number(next.slice(SHEETS.length)));
        else await runOrder(next);
      } catch (cause) {
        console.error(`[orders] ${next} failed unexpectedly`, cause);
      } finally {
        state.running = null;
        state.runningOrder = null;
        state.activity = undefined;
        state.cancelling = null;
      }
    }
  } finally {
    state.draining = false;
  }
}

async function runOrder(orderId: string): Promise<void> {
  const state = queue();
  state.runningOrder = orderId;
  try {
    await processOrder(orderId);
  } catch (cause) {
    console.error(`[orders] ${orderId} failed unexpectedly`, cause);
    await failOrder(orderId, cause instanceof Error ? cause.message : String(cause));
  } finally {
    state.runningOrder = null;
  }
}

/** Whether the worker still has something to do for an order. */
function needsWork(order: StudioOrder): boolean {
  return order.status === "waiting" || order.status === "processing";
}

/**
 * Prepare a job's orders, one after the other.
 *
 * The job is read again before each order, so orders added while it runs are
 * picked up. Each order is tried once: one that has to wait (Drive was
 * disconnected) is left for Continue.
 */
async function runJob(number: number): Promise<void> {
  const tried = new Set<string>();

  while (!cancelled()) {
    const job = await readPrintJob(number);
    if (!job || job.cancelled || job.sheetsAt) return;

    let next: string | null = null;
    for (const id of job.orderIds) {
      if (tried.has(id)) continue;
      const order = await readOrder(id);
      if (order && needsWork(order)) {
        next = id;
        break;
      }
    }
    if (!next) break;
    tried.add(next);
    await runOrder(next);
  }

  // Cancelled, even if only while its very last step was finishing.
  if (cancelled()) await withPrintJobs(() => dissolve(number));
}

async function runSheets(number: number): Promise<void> {
  const state = queue();
  try {
    await makeJobSheets(number, (activity) => {
      state.activity = activity;
    });
  } catch (cause) {
    console.error(`[orders] sheets of job ${number} failed`, cause);
    const error = cause instanceof Error ? cause.message : String(cause);
    await updatePrintJob(number, (job) => ({ ...job, error: `The sheets could not be made: ${error}` }));
  }
}

async function failOrder(orderId: string, message: string): Promise<void> {
  const order = await readOrder(orderId);
  if (!order) return;
  await writeOrder({ ...order, status: "failed", error: message, activity: undefined });
}

/* ------------------------------------------------------------------ check */

export type CheckSummary = {
  /** Orders with something to print that Shopify returned. */
  found: number;
  /** Of those, how many Studio had not seen before. */
  added: number;
  /** Orders that left New orders because Shopify has them as ready now. */
  removed: number;
  /** Orders that can go in a job. */
  ready: number;
};

/**
 * Look for orders Studio has not prepared yet. Starts nothing.
 *
 * Only reads Shopify. Orders already known are left as they are, except that a
 * line which failed is read again when its order is not in a job: that is how a
 * link or a size fixed in Shopify gets through, and that one tagged as ready
 * since leaves New orders.
 */
export async function checkNewOrders(): Promise<CheckSummary> {
  const orders = await fetchRecentOrders();

  const taken = ordersInJobs(await listPrintJobs());

  let found = 0;
  let added = 0;

  for (const shopify of orders) {
    const items = orderItems(shopify);
    if (items.length === 0) continue;

    const id = numericId(shopify.id);
    const known = await readOrder(id);
    if (known) {
      found += 1;
      if (!taken.has(id) && !isActive(id)) await refreshOrder(known, items);
      continue;
    }
    // Shipped already (orders from before Studio filed every poster): there
    // is nothing left to print.
    if (shopify.fulfilled) continue;
    found += 1;

    const now = Date.now();
    await writeOrder({
      id,
      name: shopify.name,
      createdAt: shopify.createdAt,
      items,
      status: initialStatus(items),
      markedInShopify: false,
      seenAt: now,
      updatedAt: now,
    });
    added += 1;
  }

  const removed = await retireMarkedOrders();
  const ready = (await listOrders()).filter(
    (order) => order.status !== "done" && !taken.has(order.id) && !isActive(order.id),
  ).length;

  return { found, added, removed, ready };
}

/**
 * The orders in New orders that a done tag in Shopify may take out of it.
 *
 * That includes one sent back by deleting its job, since the tag stays on in
 * Shopify: to print it again, it has to go in a new job before the next check.
 */
async function retirable(): Promise<StudioOrder[]> {
  const taken = ordersInJobs(await listPrintJobs());
  return (await listOrders()).filter(
    (order) => order.status !== "done" && !taken.has(order.id) && !isActive(order.id),
  );
}

/**
 * Take orders out of New orders that were tagged as ready in Shopify after
 * Studio found them, e.g. by hand or from another computer. The records stay,
 * as earlier orders. Returns how many.
 */
async function retireMarkedOrders(): Promise<number> {
  const candidates = await retirable();
  if (candidates.length === 0) return 0;
  const marked = await ordersMarkedReady(candidates.map((order) => order.id));
  if (marked.size === 0) return 0;

  // Read again under the lock: one may have gone into a job while Shopify answered.
  return withPrintJobs(async () => {
    const orders = (await retirable()).filter((order) => marked.has(order.id));
    for (const order of orders) {
      const unused = order.items
        .filter((item) => item.status !== "done")
        .flatMap((item) => item.prints ?? []);
      await writeOrder({
        ...order,
        status: "done",
        markedInShopify: true,
        error: undefined,
        activity: undefined,
        startedAt: undefined,
        items: order.items.map((item) =>
          item.status === "done"
            ? item
            : { ...item, status: "done", error: undefined, leftOut: undefined, prints: undefined },
        ),
      });
      await Promise.all(unused.map((print) => deletePooled(print.file)));
    }
    return orders.length;
  });
}

/** The lines of a known order that failed, as Shopify has them now. */
async function refreshOrder(order: StudioOrder, fresh: OrderItem[]): Promise<void> {
  if (order.status === "done") return;
  await upgradeLegacy(order);

  let changed = false;
  order.items = order.items.map((item) => {
    const now = fresh.find((other) => other.lineId === item.lineId);
    if (item.status !== "failed" || !now) return item;
    changed = true;
    return now;
  });
  if (changed) await writeOrder({ ...order, status: initialStatus(order.items), error: undefined });
}

/* -------------------------------------------------------------------- jobs */

/** Every order that belongs to a job, finished jobs included. */
export function ordersInJobs(jobs: PrintJob[]): Set<string> {
  return new Set(jobs.filter((job) => !job.cancelled).flatMap((job) => job.orderIds));
}

export type JobResult = { ok: true; number: number } | { ok: false; error: string };

const refuse = (error: string): JobResult => ({ ok: false, error });
const NO_DRIVE = "Google Drive is not connected. Connect it in Settings, then try again.";
const NO_JOB = "That job no longer exists.";

/** Whether a failed line is worth another try as it is. */
function retryable(item: OrderItem): boolean {
  return (
    item.photos.length > 0 ||
    (item.kind === "catalogue" && Boolean(item.printFolderId) && Boolean(item.sizeId))
  );
}

/** An order is leaving its job, so an item that job was to print without is failed again. */
async function release(order: StudioOrder): Promise<void> {
  if (order.status === "done") return;
  await makeReady({
    ...order,
    items: order.items.map((item) =>
      item.leftOut === undefined
        ? item
        : { ...item, status: "failed", error: item.leftOut, leftOut: undefined },
    ),
  });
}

/** Put an order back in line: its failed lines are tried again, finished ones are kept. */
async function makeReady(order: StudioOrder): Promise<void> {
  if (order.status === "done") return;
  await writeOrder({
    ...order,
    status: "waiting",
    activity: undefined,
    startedAt: undefined,
    error: undefined,
    items: order.items.map((item) =>
      item.status === "failed" && retryable(item)
        ? { ...item, status: "waiting", error: undefined }
        : item,
    ),
  });
}

/** The named orders, if every one of them can go in a job. */
async function freeOrders(orderIds: string[]): Promise<StudioOrder[] | string> {
  const ids = [...new Set(orderIds)];
  if (ids.length === 0) return "Choose at least one order.";
  const taken = ordersInJobs(await listPrintJobs());

  const orders: StudioOrder[] = [];
  for (const id of ids) {
    const order = await readOrder(id);
    if (!order) return "One of those orders no longer exists. Refresh the page.";
    if (taken.has(id)) return `${order.name} is already in a job.`;
    if (order.status === "done") return `${order.name} is already done.`;
    if (isActive(id)) return `${order.name} is being prepared right now.`;
    orders.push(order);
  }
  return orders;
}

/** "Start job": these orders become one job, and it goes in line. */
export async function createPrintJob(orderIds: string[]): Promise<JobResult> {
  if (!(await driveConnected())) return refuse(NO_DRIVE);

  return withPrintJobs(async () => {
    const orders = await freeOrders(orderIds);
    if (typeof orders === "string") return refuse(orders);

    const number = ((await listPrintJobs())[0]?.number ?? 0) + 1;
    for (const order of orders) await makeReady(order);
    await writePrintJob({
      number,
      createdAt: new Date().toISOString(),
      orderIds: orders.map((order) => order.id),
    });
    enqueue(`${JOB}${number}`);
    return { ok: true, number };
  });
}

/** Add orders to a job whose sheets are not made yet. */
export async function addToPrintJob(number: number, orderIds: string[]): Promise<JobResult> {
  if (!(await driveConnected())) return refuse(NO_DRIVE);

  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (job.sheetsAt || jobWork(number)?.sheets) {
      return refuse("That job's sheets are already made. Start a new job for these orders.");
    }
    const orders = await freeOrders(orderIds);
    if (typeof orders === "string") return refuse(orders);

    for (const order of orders) await makeReady(order);
    await writePrintJob({
      ...job,
      error: undefined,
      orderIds: [...job.orderIds, ...orders.map((order) => order.id)],
    });
    // Queued even when the job is running, in case it is just finishing.
    enqueue(`${JOB}${number}`);
    return { ok: true, number };
  });
}

/** Take an order out of a job. It goes back to New orders, keeping what was made. */
export async function removeFromPrintJob(number: number, orderId: string): Promise<JobResult> {
  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (!job.orderIds.includes(orderId)) return refuse("That order is not in this job.");
    if (job.sheetsAt) return refuse("This job's sheets are already made.");
    if (jobWork(number)) return refuse("Wait for the job to stop, or cancel it, first.");

    const orderIds = job.orderIds.filter((id) => id !== orderId);
    await writePrintJob({
      ...job,
      orderIds,
      error: undefined,
      ...(orderIds.length === 0 ? { cancelled: true } : {}),
    });
    const order = await readOrder(orderId);
    if (order) await release(order);
    return { ok: true, number };
  });
}

/** Close a job and send its orders back. Call with the jobs locked. */
async function dissolve(number: number): Promise<void> {
  const job = await readPrintJob(number);
  if (!job || job.cancelled || job.sheetsAt) return;
  await writePrintJob({ ...job, cancelled: true });
  for (const id of job.orderIds) {
    const order = await readOrder(id);
    if (order) await release(order);
  }
}

/**
 * Cancel a job: its orders go back to New orders, keeping any prints already
 * made. A running job stops before its next step, since an upscale or an upload
 * cannot be cut off half way.
 */
export async function cancelPrintJob(number: number): Promise<JobResult> {
  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (job.sheetsAt) return refuse("This job's sheets are already made.");

    const state = queue();
    const work = jobWork(number);
    if (work?.running && work.sheets) return refuse("Its sheets are being made. Wait for them to finish.");

    const tokens = [`${JOB}${number}`, `${SHEETS}${number}`];
    state.waiting = state.waiting.filter((token) => !tokens.includes(token));
    if (work?.running) state.cancelling = state.running;
    else await dissolve(number);
    return { ok: true, number };
  });
}

/**
 * Delete a job whose sheets are made: its PDFs go, and its orders go back to
 * New orders to be prepared from the start, since their print files were cleared
 * once they were on a sheet. What is on Drive and in Shopify stays.
 */
export async function deletePrintJob(number: number): Promise<JobResult> {
  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (!job.sheetsAt) return refuse("This job's sheets are not made yet. Cancel it instead.");
    if (jobWork(number) || job.orderIds.some(isActive)) return refuse("Wait for the job to finish first.");

    // Moved aside first: Windows refuses that while a PDF is open somewhere, and
    // then nothing has been touched yet.
    const files = printJobFiles(number);
    const old = `${files}.deleted`;
    await rm(old, { recursive: true, force: true });
    try {
      if (existsSync(files)) await rename(files, old);
    } catch {
      return refuse("One of this job's files is open in another program. Close it, then try again.");
    }

    // The orders before the job: stopped half way, the job is still there to delete.
    for (const id of job.orderIds) {
      const order = await readOrder(id);
      if (order) await startOver(order);
    }
    await writePrintJob({ ...job, cancelled: true });
    for (const folder of [old, printJobPreviews(number)]) {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
    return { ok: true, number };
  });
}

/** Forget that an order's prints were made, so its next job makes them again. */
async function startOver(order: StudioOrder): Promise<void> {
  await release({
    ...order,
    status: "waiting",
    // Otherwise a catalogue poster would count as printed already.
    markedInShopify: false,
    items: order.items.map((item) =>
      // One on a sheet from before jobs was not printed by this job.
      item.prints?.length && !item.sheets?.length
        ? { ...item, status: "waiting", error: undefined, warnings: [], prints: undefined }
        : item,
    ),
  });
}

/**
 * Retry, or Continue after Studio was closed: whatever the job was stuck on is
 * tried again. Once its sheets exist only the marking in Shopify is left to do.
 */
export async function resumePrintJob(number: number): Promise<JobResult> {
  if (!(await driveConnected())) return refuse(NO_DRIVE);

  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (jobWork(number)) return refuse("This job is already running.");

    if (job.sheetsAt) {
      enqueue(`${SHEETS}${number}`);
      return { ok: true, number };
    }
    for (const id of job.orderIds) {
      const order = await readOrder(id);
      if (order && (order.status === "failed" || needsWork(order))) await makeReady(order);
    }
    await writePrintJob({ ...job, error: undefined });
    enqueue(`${JOB}${number}`);
    return { ok: true, number };
  });
}

/**
 * Print an order without one of its failed lines, e.g. a custom poster whose
 * customer never sent a photo. The line counts as done and says so.
 */
export async function skipItem(number: number, orderId: string, lineId: string): Promise<JobResult> {
  if (!(await driveConnected())) return refuse(NO_DRIVE);

  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled || !job.orderIds.includes(orderId)) return refuse(NO_JOB);
    if (job.sheetsAt) return refuse("This job's sheets are already made.");
    if (jobWork(number)) return refuse("Wait for the job to stop first.");

    const order = await readOrder(orderId);
    const item = order?.items.find((entry) => entry.lineId === lineId);
    if (!order || item?.status !== "failed") return refuse("That item does not need leaving out.");

    // Otherwise the order would be marked ready in Shopify with nothing printed.
    const others = order.items.filter((entry) => entry !== item && entry.leftOut === undefined);
    if (!others.some((entry) => entry.prints?.length || entry.status === "failed")) {
      return refuse(`There is nothing else to print in ${order.name}. Take it out of the job instead.`);
    }

    item.status = "done";
    item.leftOut = item.error ?? "";
    item.error = undefined;
    // Back through the worker, which works out where that leaves the order.
    const failed = order.items.some((entry) => entry.status === "failed");
    await writeOrder({ ...order, status: failed ? "failed" : "waiting" });
    if (!failed) enqueue(`${JOB}${number}`);
    return { ok: true, number };
  });
}

/** "Make sheets": only for a job whose every order is prepared. */
export async function requestSheets(number: number): Promise<JobResult> {
  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job || job.cancelled) return refuse(NO_JOB);
    if (job.sheetsAt) return refuse("This job's sheets are already made.");
    if (jobWork(number)) return refuse("Wait for the job to finish preparing first.");

    for (const id of job.orderIds) {
      const order = await readOrder(id);
      if (order && order.status !== "partial" && order.status !== "done") {
        return refuse(`${order.name} is not ready. Retry it or take it out of the job first.`);
      }
    }
    await writePrintJob({ ...job, error: undefined });
    enqueue(`${SHEETS}${number}`);
    return { ok: true, number };
  });
}

/**
 * Bring orders from before Studio filed catalogue posters and sorted uploads up
 * to date, including ones already marked done in Shopify.
 *
 * A known order gets any line it does not have yet (a catalogue poster) and is
 * queued, which prepares the new lines, sorts its uploads in Shopify Files and
 * marks it again. A done order Studio has no record of (prepared on another
 * machine) is recorded with its custom lines as already done, so only the new
 * work happens. New orders are left for "Check new orders", and orders in a job
 * are left to their job.
 */
export async function catchUpOrders(): Promise<{ updated: string[]; driveConnected: boolean }> {
  const updated: string[] = [];
  const connected = await driveConnected();
  const taken = ordersInJobs(await listPrintJobs());

  for (const shopify of await fetchRecentOrders(45, { includeDone: true })) {
    const items = orderItems(shopify);
    if (items.length === 0 || shopify.fulfilled) continue;

    const id = numericId(shopify.id);
    const known = await readOrder(id);
    const done = shopify.tags.includes(DONE_TAG);
    if (!done && !known?.markedInShopify) continue; // still to be printed: that is a job's work
    if (taken.has(id)) continue;
    if (isActive(id)) continue; // being prepared now; its uploads are sorted at the end

    if (known) {
      const have = new Set(known.items.map((item) => item.lineId));
      const extra = items.filter((item) => !have.has(item.lineId));
      if (extra.length === 0 && known.uploadsFiled) continue;
      if (extra.length > 0) await writeOrder({ ...known, items: [...known.items, ...extra] });
    } else {
      const now = Date.now();
      await writeOrder({
        id,
        name: shopify.name,
        createdAt: shopify.createdAt,
        items: items.map((item) =>
          item.kind === "catalogue"
            ? item
            : {
                ...item,
                status: "done",
                error: undefined,
                warnings: ["Prepared earlier; its files are already in the order's Drive folder."],
              },
        ),
        status: "waiting",
        markedInShopify: true,
        seenAt: now,
        updatedAt: now,
      });
    }

    updated.push(shopify.name);
    if (connected) enqueue(id);
  }

  return { updated, driveConnected: connected };
}

/**
 * Orders recorded before Studio could make photo prints have their retro and
 * mini lines (and the free-gift pack) parked as "later". Move those back to
 * "waiting" so the next check picks them up.
 */
async function upgradeLegacy(order: StudioOrder): Promise<void> {
  let changed = false;

  for (const item of order.items) {
    if (item.kind !== "photo-set" || item.status !== "later") continue;

    const format = photoFormatFor(item.handle, item.sizeLabel);
    item.format = format;
    if (format) {
      item.status = "waiting";
    } else {
      item.status = "failed";
      item.error = `Could not tell which print was bought ("${item.sizeLabel || "none"}").`;
    }
    changed = true;
  }

  if (!changed) return;
  order.status = initialStatus(order.items);
  await writeOrder(order);
}

export function initialStatus(items: OrderItem[]): OrderStatus {
  if (items.some((item) => item.status === "failed")) return "failed";
  if (items.some((item) => item.status === "waiting")) return "waiting";
  if (items.some((item) => item.status === "later")) return "partial";
  // Nothing to print at all (a free gift with no photos): the worker still has
  // to file the order and tag it.
  return "waiting";
}

/* ---------------------------------------------------------------- process */

/** "Custom Poster - A4", with the copies when there is more than one. */
export function itemFolderName(item: OrderItem, taken: Set<string>): string {
  const base = safeFolderName(
    `${item.title} - ${item.sizeLabel || "no size"}${item.quantity > 1 ? ` x${item.quantity}` : ""}${
      item.borderless ? " (no border)" : item.gift ? " (free gift)" : ""
    }`,
  );
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base} (${n})`;
  taken.add(name);
  return name;
}

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

/**
 * Prepare one order: every item that is waiting, then mark the order.
 *
 * Safe to run again after a failure. Finished items are skipped, and a file
 * already on Drive with the same name and size is reused rather than uploaded
 * twice.
 */
export async function processOrder(orderId: string): Promise<void> {
  const order = await readOrder(orderId);
  if (!order) return;

  await save(order, { status: "processing", startedAt: Date.now(), error: undefined, activity: "Starting" });

  if (!(await driveConnected())) {
    await save(order, {
      status: "waiting",
      activity: undefined,
      error: "Google Drive is not connected. Connect it in Settings, then start it again.",
    });
    return;
  }

  const root = await ordersRoot();
  if (!order.driveFolderId) {
    const folder = await ensureFolder(safeFolderName(order.name), root);
    if (!folder.ok) throw new Error(folder.error);
    await save(order, {
      driveFolderId: folder.value,
      driveUrl: driveFolderUrl(folder.value),
    });
  }

  const taken = new Set<string>();
  for (const [position, item] of order.items.entries()) {
    const folderName = itemFolderName(item, taken);
    if (item.status !== "waiting") continue;

    await save(order);
    try {
      stopIfCancelled();
      item.status = await prepareItem(order, item, position, folderName);
      item.error = undefined;
    } catch (cause) {
      if (cause instanceof OrderCancelled) {
        // Returns early: no sorting of uploads or Shopify marking for a
        // half-prepared order.
        item.warnings = [];
        await clearWorkFiles(order.id);
        await park(order);
        return;
      }
      item.status = "failed";
      item.error = cause instanceof Error ? cause.message : String(cause);
      console.error(`[orders] ${order.name} ${item.title}: ${item.error}`);
    }
    await save(order, { activity: undefined });
  }

  await clearWorkFiles(order.id);
  await fileUploads(order);
  await finishOrder(order);
}

/**
 * Moves the order's uploads into its folder in Shopify Files. Tidying only:
 * a failure is logged and tried again the next time the order is processed.
 */
async function fileUploads(order: StudioOrder): Promise<void> {
  if (order.uploadsFiled || process.env.STUDIO_ORDERS_DRY_RUN === "1") return;
  try {
    await save(order, { activity: "Sorting the uploads in Shopify Files" });
    const { missing } = await fileOrderUploads(order);
    // Anything not found yet is looked for again next time.
    await save(order, { uploadsFiled: missing === 0, activity: undefined });
  } catch (cause) {
    console.warn(
      `[orders] ${order.name}: could not sort its uploads in Shopify Files: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    await save(order, { activity: undefined });
  }
}

/**
 * A catalogue poster: shortcuts in the order's folder to the print files
 * already in the poster's own Drive folder, at the size bought, and a copy of
 * each in the print pool for its sheet.
 *
 * An order Shopify already has as ready was printed before Studio made sheets
 * for posters. It only gets the shortcuts.
 */
async function prepareCatalogue(
  order: StudioOrder,
  item: OrderItem,
  position: number,
  folderName: string,
): Promise<ItemStatus> {
  if (!item.sizeId) {
    throw new Error(`Could not tell which size was bought ("${item.sizeLabel || "none"}").`);
  }
  if (!item.printFolderId) throw new Error("This poster has no Drive folder link.");

  await step(order, `${item.title}: finding the ${item.sizeLabel} print`);
  const listed = await listFolderFiles(item.printFolderId);
  if (!listed.ok) throw new Error(listed.error);

  const byName = new Map(listed.value.map((file) => [file.name, file.id]));
  const names = printFilesFor([...byName.keys()], item.sizeId, item.split);
  if (!names) {
    throw new Error(
      `The poster's Drive folder has both a whole ${item.sizeLabel} print and split panels, and Studio can't tell which was bought. Take the order out of the job, press Check new orders, then try again.`,
    );
  }
  if (names.length === 0) {
    throw new Error(`The poster's Drive folder has no ${item.sizeLabel} print file (${item.sizeId}.png).`);
  }

  const folder = await ensureFolder(folderName, order.driveFolderId!);
  if (!folder.ok) throw new Error(folder.error);
  item.folderId = folder.value;

  for (const name of names) {
    const linked = await ensureShortcut(name, byName.get(name)!, folder.value);
    if (!linked.ok) throw new Error(linked.error);
  }

  item.warnings = [];
  item.files = names;
  if (order.markedInShopify) return "done";

  const work = join(orderDir(order.id), "work", String(position + 1));
  await ensureDir(work);
  const prints: PoolPrint[] = [];
  for (const [slot, name] of names.entries()) {
    await step(
      order,
      `${item.title}: fetching the ${item.sizeLabel} print${names.length > 1 ? ` (${slot + 1} of ${names.length})` : ""}`,
    );
    const local = join(work, `${slot + 1}.png`);
    const got = await downloadFile(byName.get(name)!, local);
    if (!got.ok) throw new Error(got.error);
    prints.push(await addPoster(order, item, position, local, panelOf(name)));
  }

  item.prints = prints;
  return "pooled";
}

/** Put one poster file, or one panel of a split, in the print pool. */
async function addPoster(
  order: StudioOrder,
  item: OrderItem,
  position: number,
  path: string,
  panel: number | null,
): Promise<PoolPrint> {
  const form = panel !== null ? "panel" : item.borderless ? "borderless" : "bordered";
  const piece = posterPieceId(item.sizeId!, form);
  const relative = poolRelativePath(piece, order.id, position, panel ?? 0);
  const { warnings } = await poolPoster(path, relative, piece);
  for (const warning of warnings) {
    if (!item.warnings.includes(warning)) item.warnings.push(warning);
  }
  return { index: panel ?? 0, piece, file: relative, copies: item.quantity, sheeted: 0 };
}

async function prepareItem(
  order: StudioOrder,
  item: OrderItem,
  position: number,
  folderName: string,
): Promise<ItemStatus> {
  if (item.kind === "photo-set") return preparePhotoSet(order, item, position, folderName);
  if (item.kind === "catalogue") return prepareCatalogue(order, item, position, folderName);

  if (!item.sizeId) {
    throw new Error(
      `Could not tell which size was bought ("${item.sizeLabel || "none"}"). Expected A5, A4, A3 or 13 × 19.`,
    );
  }
  if (item.photos.length === 0) throw new Error("This line has no artwork attached.");

  item.warnings = [];
  if (item.photos.length > 1) {
    item.warnings.push(`This line has ${item.photos.length} photos; only the first was used.`);
  }
  const photo = item.photos[0];
  const kind = item.kind === "split" ? "split" : "poster";

  const work = join(orderDir(order.id), "work", String(position + 1));
  const label = `${order.name} ${item.title}`;

  await step(order, `${item.title}: downloading the photo`);
  const original = await downloadArtwork(photo.url, work);

  await step(order, `${item.title}: preparing the ${item.sizeLabel} print`);
  const rendered = await renderOrderPhoto({
    sourcePath: original.path,
    workDir: join(work, "scratch"),
    outDir: join(work, "out"),
    sizeId: item.sizeId,
    kind,
    crop: photo.crop,
    label,
  });
  item.warnings.push(...rendered.warnings);

  const folder = await ensureFolder(folderName, order.driveFolderId!);
  if (!folder.ok) throw new Error(folder.error);
  item.folderId = folder.value;

  const uploads = [
    { path: original.path, name: `original.${original.ext}`, mime: MIME[original.ext] },
    ...rendered.files.map((file) => ({ ...file, mime: "image/png" })),
  ];

  const names: string[] = [];
  for (const [index, upload] of uploads.entries()) {
    await step(order, `${item.title}: uploading ${index + 1} of ${uploads.length} to Drive`);

    const bytes = (await stat(upload.path)).size;
    const existing = await findFile(upload.name, folder.value, bytes);
    if (!existing.ok) throw new Error(existing.error);

    if (!existing.value) {
      const sent = await uploadFile({
        localPath: upload.path,
        name: upload.name,
        parentId: folder.value,
        mimeType: upload.mime,
      });
      if (!sent.ok) throw new Error(sent.error);
    }
    names.push(upload.name);
  }

  item.files = names;
  await step(order, `${item.title}: getting it ready for a sheet`);
  item.prints = [];
  for (const file of rendered.files) {
    item.prints.push(await addPoster(order, item, position, file.path, panelOf(file.name)));
  }
  return "pooled";
}

/**
 * A retro or mini set: one bordered print per photo, at true size.
 *
 * The prints are not final files. They go to the order's Drive folder (handy
 * for a reprint) and into the print pool, where they wait for their job's
 * sheets. The item is `pooled` until those are made.
 */
async function preparePhotoSet(
  order: StudioOrder,
  item: OrderItem,
  position: number,
  folderName: string,
): Promise<ItemStatus> {
  if (!item.format) {
    throw new Error(`Could not tell which print was bought ("${item.sizeLabel || "none"}").`);
  }
  if (item.photos.length === 0) throw new Error("This line has no artwork attached.");

  const format = PHOTO_FORMATS[item.format];
  const total = item.photos.length;

  item.warnings = [];
  if (item.expectedPhotos && total !== item.expectedPhotos) {
    item.warnings.push(
      `The set should have ${item.expectedPhotos} photos but the order has ${total}.`,
    );
  }

  const folder = await ensureFolder(folderName, order.driveFolderId!);
  if (!folder.ok) throw new Error(folder.error);
  item.folderId = folder.value;

  const prints: NonNullable<OrderItem["prints"]> = [];
  const names: string[] = [];

  for (const [slot, photo] of item.photos.entries()) {
    const number = String(slot + 1).padStart(2, "0");
    const where = `${item.title}: photo ${slot + 1} of ${total}`;
    const work = join(orderDir(order.id), "work", String(position + 1), number);

    try {
      await step(order, `${where}, downloading`);
      const original = await downloadArtwork(photo.url, work);

      await step(order, `${where}, preparing the print`);
      const relative = poolRelativePath(item.format, order.id, position, photo.index);
      const outPath = poolAbsolutePath(relative);
      const rendered = await renderPhotoPrint({
        sourcePath: original.path,
        workDir: join(work, "scratch"),
        outPath,
        format,
        crop: photo.crop,
        label: `${order.name} ${item.title} ${number}`,
      });
      item.warnings.push(...rendered.warnings.map((warning) => `Photo ${slot + 1}: ${warning}`));
      await writeThumb(relative);

      const uploads = [
        { path: original.path, name: `original-${number}.${original.ext}`, mime: MIME[original.ext] },
        { path: outPath, name: `print-${number}.png`, mime: "image/png" },
      ];
      for (const upload of uploads) {
        await step(order, `${where}, uploading ${upload.name}`);
        const bytes = (await stat(upload.path)).size;
        const existing = await findFile(upload.name, folder.value, bytes);
        if (!existing.ok) throw new Error(existing.error);
        if (!existing.value) {
          const sent = await uploadFile({
            localPath: upload.path,
            name: upload.name,
            parentId: folder.value,
            mimeType: upload.mime,
          });
          if (!sent.ok) throw new Error(sent.error);
        }
        names.push(upload.name);
      }

      prints.push({ index: photo.index, piece: item.format, file: relative, copies: item.quantity, sheeted: 0 });
    } catch (cause) {
      if (cause instanceof OrderCancelled) throw cause;
      throw new Error(
        `Photo ${slot + 1} of ${total}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  item.files = names;
  item.prints = prints;
  return "pooled";
}
