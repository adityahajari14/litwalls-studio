import "server-only";

import { join } from "node:path";

import { driveConnected } from "@/lib/drive/auth";
import {
  ensureFolder,
  ensureShortcut,
  findFile,
  listFolderFiles,
  uploadFile,
} from "@/lib/drive/files";
import { driveFolderUrl, safeFolderName } from "@/lib/drive/naming";
import { downloadArtwork } from "@/lib/orders/download";
import { numericId, orderItems, printFileNames } from "@/lib/orders/extract";
import { finishOrder, ordersRoot, save } from "@/lib/orders/lifecycle";
import { PHOTO_FORMATS, photoFormatFor } from "@/lib/orders/photo-formats";
import { poolAbsolutePath, poolRelativePath } from "@/lib/orders/pool-store";
import { renderOrderPhoto, renderPhotoPrint } from "@/lib/orders/render";
import { makeSheets, sheetJobState } from "@/lib/orders/sheets";
import type { PhotoFormatId } from "@/lib/orders/photo-formats";
import { fetchRecentOrders } from "@/lib/orders/shopify";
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
  type StudioOrder,
} from "@/lib/orders/types";
import { stat } from "node:fs/promises";

/**
 * Checking for orders, and preparing them.
 *
 * Nothing here runs by itself. `checkNewOrders` ("Check new orders") reads
 * Shopify and records the orders it has not seen. `startOrders` ("Start
 * preparing") hands them to a single worker that prepares them one at a time
 * (the upscaler uses the one GPU, so more at once would only queue), and
 * `cancelOrders` ("Cancel") takes them back.
 */

type Queue = {
  waiting: string[];
  running: string | null;
  draining: boolean;
  /** The running order, once someone has asked for it to stop. */
  cancelling?: string | null;
};

const holder = globalThis as typeof globalThis & { __litwallsOrderQueue?: Queue };

/** Held on globalThis so a hot reload does not start a second worker. */
function queue(): Queue {
  holder.__litwallsOrderQueue ??= { waiting: [], running: null, draining: false };
  return holder.__litwallsOrderQueue;
}

export function queueStatus() {
  const state = queue();
  return { running: state.running, waiting: state.waiting.length };
}

/** Whether this process is working on, or about to work on, the order. */
export function isActive(orderId: string): boolean {
  const state = queue();
  return state.running === orderId || state.waiting.includes(orderId);
}

/** Whether the order was cancelled and is finishing the step it was on. */
export function isStopping(orderId: string): boolean {
  return queue().cancelling === orderId;
}

/** Thrown between steps to abandon a cancelled order. Not a failure. */
class OrderCancelled extends Error {}

function stopIfCancelled(orderId: string): void {
  if (isStopping(orderId)) throw new OrderCancelled();
}

/** Start the next step of an order, unless it has been cancelled. */
async function step(order: StudioOrder, activity: string): Promise<void> {
  stopIfCancelled(order.id);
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

const SHEETS_PREFIX = "sheets:";

/** Queue a sheet-making run for the given print types (all when none). */
export function enqueueSheets(formats?: PhotoFormatId[]): boolean {
  const state = queue();
  const token = `${SHEETS_PREFIX}${formats?.length ? formats.join(",") : "all"}`;
  if (state.waiting.includes(token) || state.running === token) return false;

  state.waiting.push(token);
  sheetJobState().error = undefined;
  void drain();
  return true;
}

export function enqueueOrder(orderId: string): void {
  const state = queue();
  if (isActive(orderId)) return;
  state.waiting.push(orderId);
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
        if (next.startsWith(SHEETS_PREFIX)) {
          const list = next.slice(SHEETS_PREFIX.length);
          await makeSheets(list === "all" ? undefined : (list.split(",") as PhotoFormatId[]));
        } else {
          await processOrder(next);
        }
      } catch (cause) {
        console.error(`[orders] ${next} failed unexpectedly`, cause);
        await failOrder(next, cause instanceof Error ? cause.message : String(cause));
      } finally {
        state.running = null;
        state.cancelling = null;
      }
    }
  } finally {
    state.draining = false;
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
  /** Orders waiting to be started. */
  ready: number;
};

/**
 * Look for orders Studio has not prepared yet. Starts nothing.
 *
 * Only reads Shopify. Orders already known are left exactly as they are —
 * finished ones are never touched again, and failed ones wait for a Retry.
 */
export async function checkNewOrders(): Promise<CheckSummary> {
  const orders = await fetchRecentOrders();

  let found = 0;
  let added = 0;

  for (const shopify of orders) {
    const items = orderItems(shopify);
    if (items.length === 0) continue;

    const id = numericId(shopify.id);
    const known = await readOrder(id);
    if (known) {
      found += 1;
      await upgradeLegacy(known);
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

  const ready = (await listOrders()).filter(
    (order) => order.status === "waiting" && !isActive(order.id),
  ).length;

  return { found, added, ready };
}

/* --------------------------------------------------------- start and cancel */

/** Queue every waiting order, or just the one named. */
export async function startOrders(
  orderId?: string,
): Promise<{ queued: number; driveConnected: boolean }> {
  if (!(await driveConnected())) return { queued: 0, driveConnected: false };

  let queued = 0;
  for (const order of await listOrders()) {
    if (orderId && order.id !== orderId) continue;
    if (order.status !== "waiting" || isActive(order.id)) continue;
    enqueueOrder(order.id);
    queued += 1;
  }

  return { queued, driveConnected: true };
}

/**
 * Cancel every queued and running order, or just the one named.
 *
 * A queued order simply leaves the queue. The running one stops before its next
 * step (an upscale or an upload cannot be cut off half way) and goes back to
 * waiting, keeping the items it had finished. Sheet runs are left alone.
 */
export async function cancelOrders(orderId?: string): Promise<{ cancelled: number }> {
  const state = queue();
  const wanted = (id: string) => !id.startsWith(SHEETS_PREFIX) && (!orderId || id === orderId);

  const dropped = state.waiting.filter(wanted);
  state.waiting = state.waiting.filter((id) => !wanted(id));

  let cancelled = dropped.length;
  if (state.running && wanted(state.running) && state.cancelling !== state.running) {
    state.cancelling = state.running;
    cancelled += 1;
  }

  // Queued orders are normally "waiting" already. One queued by the catch-up can
  // still say "done" with a new line to prepare, and would have no Start button.
  for (const id of dropped) {
    const order = await readOrder(id);
    if (order && order.status !== "waiting" && order.items.some((item) => item.status === "waiting")) {
      await park(order);
    }
  }

  return { cancelled };
}

/**
 * Bring orders from before Studio filed catalogue posters and sorted uploads up
 * to date, including ones already marked done in Shopify.
 *
 * A known order gets any line it does not have yet (a catalogue poster) and is
 * queued, which prepares the new lines, sorts its uploads in Shopify Files and
 * marks it again. A done order Studio has no record of (prepared on another
 * machine) is recorded with its custom lines as already done, so only the new
 * work happens. New orders are left for "Check new orders".
 */
export async function catchUpOrders(): Promise<{ updated: string[]; driveConnected: boolean }> {
  const updated: string[] = [];
  const connected = await driveConnected();

  for (const shopify of await fetchRecentOrders(45, { includeDone: true })) {
    const items = orderItems(shopify);
    if (items.length === 0 || shopify.fulfilled) continue;

    const id = numericId(shopify.id);
    const known = await readOrder(id);
    const done = shopify.tags.includes(DONE_TAG);
    if (!known && !done) continue; // a new order: "Check new orders" takes it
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
    if (connected) enqueueOrder(id);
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

/** Put the failed items of an order back in line and queue it again. */
export async function retryOrder(orderId: string): Promise<boolean> {
  const order = await readOrder(orderId);
  if (!order || isActive(orderId)) return false;

  await writeOrder({
    ...order,
    status: "waiting",
    error: undefined,
    items: order.items.map((item) =>
      item.status === "failed" &&
      (item.photos.length > 0 || (item.kind === "catalogue" && item.printFolderId && item.sizeId))
        ? { ...item, status: "waiting", error: undefined }
        : item,
    ),
  });

  if (!(await driveConnected())) return false;
  enqueueOrder(orderId);
  return true;
}

/* ---------------------------------------------------------------- process */

/** "Custom Poster - A4", with the copies when there is more than one. */
export function itemFolderName(item: OrderItem, taken: Set<string>): string {
  const base = safeFolderName(
    `${item.title} - ${item.sizeLabel || "no size"}${item.quantity > 1 ? ` x${item.quantity}` : ""}${
      item.gift ? " (free gift)" : ""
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
      stopIfCancelled(order.id);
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
 * already in the poster's own Drive folder, at the size bought.
 */
async function prepareCatalogue(
  order: StudioOrder,
  item: OrderItem,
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
  const names = printFileNames([...byName.keys()], item.sizeId);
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
  return "done";
}

async function prepareItem(
  order: StudioOrder,
  item: OrderItem,
  position: number,
  folderName: string,
): Promise<ItemStatus> {
  if (item.kind === "photo-set") return preparePhotoSet(order, item, position, folderName);
  if (item.kind === "catalogue") return prepareCatalogue(order, item, folderName);

  if (!item.sizeId) {
    throw new Error(
      `Could not tell which size was bought ("${item.sizeLabel || "none"}"). Expected A5, A4 or A3.`,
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
  return "done";
}

/**
 * A retro or mini set: one bordered print per photo, at true size.
 *
 * The prints are not final files. They go to the order's Drive folder (handy
 * for a reprint) and into the print pool, where the sheet maker puts them on
 * sheets with other orders' prints. The item is `pooled` until that happens.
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

      prints.push({ index: photo.index, file: relative, copies: item.quantity, sheeted: 0 });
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
