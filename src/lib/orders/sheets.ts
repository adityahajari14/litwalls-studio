import "server-only";

import { existsSync } from "node:fs";
import { rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { driveConnected } from "@/lib/drive/auth";
import { ensureFolder, findFile, uploadFile } from "@/lib/drive/files";
import { finishOrder, ordersRoot, save } from "@/lib/orders/lifecycle";
import { PHOTO_FORMAT_IDS, PHOTO_FORMATS, type PhotoFormatId } from "@/lib/orders/photo-formats";
import { collectPool, type PoolEntry } from "@/lib/orders/pool-plan";
import {
  nextSheetNumber,
  poolAbsolutePath,
  SHEETS_DIR,
  writeSheetRecord,
  type SheetRecord,
} from "@/lib/orders/pool-store";
import { renderSheet } from "@/lib/orders/sheet-draw";
import { assignSheets, packingList, sheetGrid } from "@/lib/orders/sheet-layout";
import { listOrders, readOrder } from "@/lib/orders/store";
import { ensureDir } from "@/lib/pipeline/paths";

/**
 * Make sheets from the waiting prints.
 *
 * Runs on the order worker's queue, so it never reads the pool while an order
 * is still writing to it. Each sheet is finished completely — drawn, uploaded,
 * recorded, its prints marked — before the next is started, so a failure part
 * way through leaves the earlier sheets properly accounted for and the rest
 * still waiting.
 */

export type SheetJobState = {
  running: boolean;
  activity?: string;
  /** The last problem, kept until the next run. */
  error?: string;
  /** How many sheets the last run made. */
  made?: number;
};

const holder = globalThis as typeof globalThis & { __litwallsSheetJob?: SheetJobState };

export function sheetJobState(): SheetJobState {
  holder.__litwallsSheetJob ??= { running: false };
  return holder.__litwallsSheetJob;
}

/** The Drive folder a print type's sheets go in: Litwalls Orders / Sheets / <type>. */
async function sheetsFolder(formatId: PhotoFormatId): Promise<string> {
  const root = await ordersRoot();
  const sheets = await ensureFolder("Sheets", root);
  if (!sheets.ok) throw new Error(sheets.error);
  const folder = await ensureFolder(PHOTO_FORMATS[formatId].fileLabel, sheets.value);
  if (!folder.ok) throw new Error(folder.error);
  return folder.value;
}

async function uploadOnce(options: {
  localPath: string;
  name: string;
  parentId: string;
  mimeType: string;
}): Promise<string> {
  const bytes = (await stat(options.localPath)).size;
  const existing = await findFile(options.name, options.parentId, bytes);
  if (!existing.ok) throw new Error(existing.error);
  if (existing.value) return existing.value;

  const sent = await uploadFile(options);
  if (!sent.ok) throw new Error(sent.error);
  return sent.value;
}

/**
 * Prints whose file has gone missing cannot be put on a sheet. Their item is
 * failed with a plain reason rather than the whole job stopping on them.
 */
async function dropMissing(entries: PoolEntry[]): Promise<PoolEntry[]> {
  const missing = new Set<string>();
  for (const entry of entries) {
    if (!existsSync(poolAbsolutePath(entry.file))) {
      missing.add(`${entry.ref.orderId}:${entry.ref.itemIndex}`);
    }
  }

  for (const key of missing) {
    const [orderId, itemIndex] = key.split(":");
    const order = await readOrder(orderId);
    const item = order?.items[Number(itemIndex)];
    if (!order || !item) continue;

    item.status = "failed";
    item.error = "A print file went missing before its sheet was made. Retry to make it again.";
    item.prints = undefined;
    await save(order);
    await finishOrder(order);
  }

  return entries.filter((entry) => !missing.has(`${entry.ref.orderId}:${entry.ref.itemIndex}`));
}

/**
 * Make sheets for the given print types (all of them when none are given).
 * Partly filled sheets are made too: this only ever runs because someone asked.
 */
export async function makeSheets(only?: PhotoFormatId[]): Promise<{ made: number }> {
  const state = sheetJobState();
  state.running = true;
  state.error = undefined;
  state.made = 0;
  state.activity = "Looking at the waiting prints";

  try {
    if (!(await driveConnected())) {
      throw new Error("Google Drive is not connected. Connect it in Settings, then try again.");
    }

    const formats = only?.length ? only : PHOTO_FORMAT_IDS;
    let made = 0;

    for (const formatId of formats) {
      const pool = collectPool(await listOrders());
      const entries = await dropMissing(pool.get(formatId) ?? []);
      if (entries.length === 0) continue;

      const grid = sheetGrid(formatId);
      const byKey = new Map<string, PoolEntry[]>();
      for (const entry of entries) {
        byKey.set(entry.cell.printKey, [...(byKey.get(entry.cell.printKey) ?? []), entry]);
      }

      const plan = assignSheets(
        entries.map((entry) => entry.cell),
        grid.capacity,
      );
      const folderId = await sheetsFolder(formatId);

      for (const cells of plan) {
        // Hand each cell its entry: a print with several copies has several
        // identical cells, and each takes one.
        const used = cells.map((cell) => byKey.get(cell.printKey)!.shift()!);

        const number = await nextSheetNumber();
        const pad = String(number).padStart(4, "0");
        const label = PHOTO_FORMATS[formatId].fileLabel;
        const fileName = `Sheet ${pad} - ${label}.jpg`;
        const packing = packingList({
          sheetNumber: number,
          formatId,
          cells,
          made: new Date(),
        });

        state.activity = `Sheet ${made + 1}: drawing ${cells.length} prints`;
        await ensureDir(SHEETS_DIR);
        const jpg = join(SHEETS_DIR, `${pad}.jpg`);
        const txt = join(SHEETS_DIR, `${pad}.txt`);

        try {
          await renderSheet({
            formatId,
            prints: used.map((entry) => ({
              file: poolAbsolutePath(entry.file),
              orderName: entry.cell.orderName,
            })),
            outPath: jpg,
          });
          await writeFile(txt, packing, "utf8");

          state.activity = `Sheet ${made + 1}: uploading to Drive`;
          const driveFileId = await uploadOnce({
            localPath: jpg,
            name: fileName,
            parentId: folderId,
            mimeType: "image/jpeg",
          });
          await uploadOnce({
            localPath: txt,
            name: `Sheet ${pad} - ${label} - packing list.txt`,
            parentId: folderId,
            mimeType: "text/plain",
          });

          const counts = new Map<string, number>();
          for (const cell of cells) counts.set(cell.orderName, (counts.get(cell.orderName) ?? 0) + 1);

          const record: SheetRecord = {
            number,
            formatId,
            fileName,
            createdAt: new Date().toISOString(),
            prints: cells.length,
            capacity: grid.capacity,
            orders: [...counts].map(([name, prints]) => ({ name, prints })),
            packing,
            driveFileId,
            driveUrl: `https://drive.google.com/file/d/${driveFileId}/view`,
          };
          await writeSheetRecord(record);
        } finally {
          // A trial run keeps the sheet files so they can be looked at.
          if (process.env.STUDIO_ORDERS_DRY_RUN !== "1") {
            await Promise.all([rm(jpg, { force: true }), rm(txt, { force: true })]);
          }
        }

        await markSheeted(used, number);
        made += 1;
        state.made = made;
      }
    }

    state.activity = undefined;
    return { made };
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
    state.activity = undefined;
    console.error("[sheets] failed", cause);
    return { made: state.made ?? 0 };
  } finally {
    state.running = false;
    state.activity = undefined;
  }
}

/**
 * Record that these prints are now on an uploaded sheet. An item whose every
 * print is on a sheet is done; an order whose items are all done is marked in
 * Shopify. The pooled files that are no longer needed are deleted.
 */
async function markSheeted(used: PoolEntry[], sheetNumber: number): Promise<void> {
  const perOrder = new Map<string, PoolEntry[]>();
  for (const entry of used) {
    perOrder.set(entry.ref.orderId, [...(perOrder.get(entry.ref.orderId) ?? []), entry]);
  }

  for (const [orderId, entries] of perOrder) {
    const order = await readOrder(orderId);
    if (!order) continue;

    const touched = new Set<number>();
    for (const { ref } of entries) {
      const print = order.items[ref.itemIndex]?.prints?.[ref.printIndex];
      if (!print) continue;
      print.sheeted = Math.min(print.copies, print.sheeted + 1);
      touched.add(ref.itemIndex);

      const item = order.items[ref.itemIndex];
      item.sheets = [...new Set([...(item.sheets ?? []), sheetNumber])].sort((a, b) => a - b);
    }

    for (const itemIndex of touched) {
      const item = order.items[itemIndex];
      const prints = item.prints ?? [];
      if (prints.every((print) => print.sheeted >= print.copies)) {
        item.status = "done";
        for (const print of prints) {
          await rm(poolAbsolutePath(print.file), { force: true }).catch(() => undefined);
        }
      }
    }

    await save(order);
    await finishOrder(order);
  }
}
