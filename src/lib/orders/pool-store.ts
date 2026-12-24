import "server-only";

import { readdir, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import type { PhotoFormatId } from "@/lib/orders/photo-formats";
import type { PieceId } from "@/lib/orders/pieces";
import { WORKSPACE } from "@/lib/pipeline/paths";

/**
 * Where made-but-not-yet-sheeted prints live, and the sheets from before jobs.
 *
 * The prints are kept outside the order's own folder on purpose: an order's
 * working files are deleted the moment it has been processed, but a print has
 * to survive until its sheet is made, which can be days later.
 */

export const POOL_DIR = join(WORKSPACE, "print-pool");
export const SHEETS_DIR = join(WORKSPACE, "sheets");

/** The pool-relative name of one print: deterministic, so a Retry overwrites rather than duplicates. */
export function poolRelativePath(
  piece: PieceId,
  orderId: string,
  itemIndex: number,
  photoIndex: number,
): string {
  const pad = (n: number) => String(n + 1).padStart(2, "0");
  return `${piece}/${orderId}-${pad(itemIndex)}-${pad(photoIndex)}.png`;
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

/** The small copy of a pooled print the screen's sheet previews are drawn from. */
export function thumbPath(relative: string): string {
  return `${poolAbsolutePath(relative)}.thumb.jpg`;
}

/** Delete a pooled print and its small copy. */
export async function deletePooled(relative: string): Promise<void> {
  await Promise.all(
    [poolAbsolutePath(relative), thumbPath(relative)].map((path) =>
      rm(path, { force: true }).catch(() => undefined),
    ),
  );
}

/* ------------------------------------------------------- sheets from before jobs */

/** A sheet from when prints of all orders shared one pool and sheets went to Drive. */
export type SheetRecord = {
  number: number;
  formatId: PhotoFormatId;
  createdAt: string;
  driveUrl?: string;
};

/** Every such sheet, newest first. None are made any more. */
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
