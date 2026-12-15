import "server-only";

import { readdir, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import type { PhotoFormatId } from "@/lib/orders/photo-formats";
import { WORKSPACE, writeJsonAtomic } from "@/lib/pipeline/paths";

/**
 * Where made-but-not-yet-sheeted prints live, and the record of every sheet.
 *
 * The prints are kept outside the order's own folder on purpose: an order's
 * working files are deleted the moment it has been processed, but a print has
 * to survive until its sheet is made, which can be days later.
 */

export const POOL_DIR = join(WORKSPACE, "print-pool");
export const SHEETS_DIR = join(WORKSPACE, "sheets");

/** The pool-relative name of one print: deterministic, so a Retry overwrites rather than duplicates. */
export function poolRelativePath(
  formatId: PhotoFormatId,
  orderId: string,
  itemIndex: number,
  photoIndex: number,
): string {
  const pad = (n: number) => String(n + 1).padStart(2, "0");
  return `${formatId}/${orderId}-${pad(itemIndex)}-${pad(photoIndex)}.png`;
}

/** The absolute path of a pooled print, refusing anything that points outside the pool. */
export function poolAbsolutePath(relative: string): string {
  const root = resolve(POOL_DIR);
  const full = resolve(root, relative);
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`Print path escapes the pool: ${relative}`);
  }
  return full;
}

/* ------------------------------------------------------------------ sheet records */

export type SheetRecord = {
  /** Running number across all print types. */
  number: number;
  formatId: PhotoFormatId;
  fileName: string;
  createdAt: string;
  prints: number;
  capacity: number;
  /** Order numbers and how many of their prints are on the sheet. */
  orders: { name: string; prints: number }[];
  /** The packing list, as text. */
  packing: string;
  driveFileId?: string;
  driveUrl?: string;
};

function sheetFile(number: number): string {
  return join(SHEETS_DIR, `${String(number).padStart(4, "0")}.json`);
}

export async function writeSheetRecord(record: SheetRecord): Promise<void> {
  await writeJsonAtomic(sheetFile(record.number), record);
}

/** Every sheet made so far, newest first. */
export async function listSheets(): Promise<SheetRecord[]> {
  let names: string[];
  try {
    names = await readdir(SHEETS_DIR);
  } catch {
    return [];
  }

  const records = await Promise.all(
    names
      .filter((name) => /^\d{4,}\.json$/.test(name))
      .map(async (name) => {
        try {
          return JSON.parse(await readFile(join(SHEETS_DIR, name), "utf8")) as SheetRecord;
        } catch {
          return null;
        }
      }),
  );

  return records
    .filter((record): record is SheetRecord => record !== null)
    .sort((a, b) => b.number - a.number);
}

export async function nextSheetNumber(): Promise<number> {
  const [latest] = await listSheets();
  return (latest?.number ?? 0) + 1;
}
