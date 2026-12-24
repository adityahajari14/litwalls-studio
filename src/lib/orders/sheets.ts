import "server-only";

import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { safeFolderName } from "@/lib/drive/naming";
import {
  jobName,
  printJobDir,
  printJobFiles,
  readPrintJob,
  sheetPreviewFile,
  updatePrintJob,
  type JobSheet,
  type PrintJob,
} from "@/lib/orders/job-store";
import { finishOrder, save } from "@/lib/orders/lifecycle";
import { PAPERS, PIECES, type PieceId } from "@/lib/orders/pieces";
import { collectPrints, type PrintEntry } from "@/lib/orders/pool-plan";
import { deletePooled, poolAbsolutePath, thumbPath } from "@/lib/orders/pool-store";
import { writeThumb } from "@/lib/orders/print-files";
import { drawSheet } from "@/lib/orders/sheet-draw";
import { planSheets, sheetPieces, type Sheet } from "@/lib/orders/sheet-layout";
import { readOrder } from "@/lib/orders/store";
import type { StudioOrder } from "@/lib/orders/types";
import { ensureDir } from "@/lib/pipeline/paths";

/**
 * Making a job's sheets.
 *
 * All of them are drawn into a side folder first, then moved into place and
 * recorded together, so a job either has its complete set of sheets or none.
 * Only then are its prints marked as printed, its orders marked in Shopify and
 * the pooled files deleted. That second half can be run again at any time: a
 * job whose sheets exist never draws them twice.
 */

/** How big the screen's pictures of a sheet are, against the real thing. */
const PREVIEW_SCALE = 0.2;

export async function jobOrders(job: PrintJob): Promise<StudioOrder[]> {
  const orders = await Promise.all(job.orderIds.map((id) => readOrder(id)));
  return orders.filter((order): order is StudioOrder => order !== null);
}

/** "2 × A4, 1 × A5". */
export function describePieces(pieces: PieceId[]): string {
  const counts = new Map<PieceId, number>();
  for (const piece of pieces) counts.set(piece, (counts.get(piece) ?? 0) + 1);
  return [...counts].map(([piece, count]) => `${count} × ${PIECES[piece].label}`).join(", ");
}

export function sheetContents(sheet: Sheet<PrintEntry>): string {
  return describePieces(sheetPieces(sheet).map((placed) => placed.piece));
}

export function sheetOrders(sheet: Sheet<PrintEntry>): string[] {
  return [...new Set(sheetPieces(sheet).map((placed) => placed.entry.orderName))];
}

/** Where each sheet goes in the ZIP, numbered within its paper size. */
export function sheetFiles(sheets: Sheet<PrintEntry>[]): string[] {
  const next = new Map<string, number>();
  return sheets.map((sheet) => {
    const number = (next.get(sheet.paper) ?? 0) + 1;
    next.set(sheet.paper, number);
    let name = `${sheet.paper}-${String(number).padStart(2, "0")}`;

    // A 13 × 19 poster has no room for its order number, so its name carries it.
    const [first] = sheetPieces(sheet);
    if (PIECES[first.piece].fullSheet) {
      const { orderName, title, panel } = first.entry;
      const poster = title.replace(/\s*\|.*$/, "").slice(0, 60);
      name += ` - ${orderName} - ${poster}${panel ? ` (panel ${panel} of 3)` : ""}`;
    }
    return `${sheet.paper} paper/${safeFolderName(name)}.jpg`;
  });
}

/** The note in the ZIP: how to print it, and what is on every sheet. No customer details. */
export function printNote(jobNumber: number, sheets: Sheet<PrintEntry>[], made: Date): string {
  const files = sheetFiles(sheets);
  const lines = [
    `Litwalls print job ${jobName(jobNumber)} - ${made.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`,
    "",
    "PRINT",
  ];
  for (const paper of Object.values(PAPERS)) {
    const count = sheets.filter((sheet) => sheet.paper === paper.id).length;
    if (count === 0) continue;
    lines.push(
      `  ${count} sheet${count === 1 ? "" : "s"} on ${paper.id.replace("x", " x ")} inch paper (folder "${paper.id} paper", each file is ${paper.fileSize})`,
    );
  }
  lines.push(
    "",
    "  Print every file once, at 100% (actual size), centred on the paper.",
    "  Do not use \"fit to page\" or \"scale to fit\".",
    "",
    "CUT",
    "  1. Cut the rows apart, along the lines that run side to side.",
    "  2. Cut the pieces out of each row, along the lines that run up and down.",
    "  Cut on the side of the line that faces the print, so no line is left on it.",
    "  Where two rows touch, one cut along the line between them does both.",
    "  The white border around A5, A4 and A3 posters stays on.",
    "  13 x 19 posters are not cut.",
    "",
    "WHAT IS ON EACH SHEET",
  );
  sheets.forEach((sheet, index) => {
    lines.push("", `  ${files[index].split("/").pop()}`);
    sheet.rows.forEach((row, at) => {
      const spots = row.placed.map(({ entry }) => entry.label).join("   ");
      lines.push(`    Row ${at + 1} (${plain(PIECES[row.spec.piece].label)}):  ${spots}`);
    });
  });
  return `${lines.join("\r\n")}\r\n`;
}

/** Notepad at a print shop may not know the typographic marks. */
function plain(text: string): string {
  return text.replaceAll("″", '"').replaceAll("×", "x");
}

/** One waiting sheet as a small picture, exactly as it would be made now. */
export async function drawPreview(sheet: Sheet<PrintEntry>): Promise<Buffer> {
  await Promise.all(
    [...new Set(sheetPieces(sheet).map(({ entry }) => entry.file))].map(async (file) => {
      if (!existsSync(thumbPath(file))) await writeThumb(file);
    }),
  );
  return drawSheet(sheet, (entry) => thumbPath(entry.file), PREVIEW_SCALE);
}

/** The picture of sheet `index`: from disk once made, drawn from the plan before. */
export async function sheetPreview(job: PrintJob, index: number): Promise<Buffer | null> {
  if (job.sheetsAt) return readFile(sheetPreviewFile(job.number, index)).catch(() => null);
  const sheet = planSheets(collectPrints(await jobOrders(job)))[index];
  return sheet ? drawPreview(sheet) : null;
}

/**
 * Prints whose file has gone missing cannot be put on a sheet. Their item fails
 * with a plain reason, and no sheets are made until it is made again.
 */
async function failMissing(orders: StudioOrder[]): Promise<boolean> {
  let missing = false;
  for (const order of orders) {
    let changed = false;
    for (const item of order.items) {
      if (item.status !== "pooled") continue;
      if ((item.prints ?? []).every((print) => existsSync(poolAbsolutePath(print.file)))) continue;
      item.status = "failed";
      item.error = "A print file went missing before its sheet was made. Retry to make it again.";
      item.prints = undefined;
      changed = true;
    }
    if (changed) {
      missing = true;
      await finishOrder(order);
    }
  }
  return missing;
}

/** Move a finished folder into place, over whatever a stopped run left there. */
async function replaceFolder(from: string, to: string): Promise<void> {
  await rm(to, { recursive: true, force: true });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (cause) {
      // Windows refuses while anything (a virus scanner) still has a file open.
      if (attempt >= 8) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
}

/**
 * Make every sheet of a job, or, when they are made already, just finish what
 * comes after. Throws with a plain reason when it cannot.
 */
export async function makeJobSheets(
  number: number,
  report: (activity: string) => void = () => undefined,
): Promise<void> {
  let job = await readPrintJob(number);
  if (!job || job.cancelled) return;

  if (!job.sheetsAt) {
    const orders = await jobOrders(job);
    const unready = orders.filter((order) =>
      order.items.some((item) => item.status !== "pooled" && item.status !== "done"),
    );
    if (unready.length > 0) {
      throw new Error(`Not ready yet: ${unready.map((order) => order.name).join(", ")}.`);
    }
    if (await failMissing(orders)) return;

    const sheets = planSheets(collectPrints(orders));
    if (sheets.length === 0) throw new Error("There is nothing to print in this job.");

    const made = new Date();
    const files = sheetFiles(sheets);
    const temp = join(printJobDir(number), "files.tmp");
    await rm(temp, { recursive: true, force: true });

    for (const [index, sheet] of sheets.entries()) {
      report(`Drawing sheet ${index + 1} of ${sheets.length}`);
      const path = join(temp, files[index]);
      await ensureDir(dirname(path));
      await writeFile(path, await drawSheet(sheet, (entry) => poolAbsolutePath(entry.file)));

      const preview = sheetPreviewFile(number, index);
      await ensureDir(dirname(preview));
      await writeFile(preview, await drawPreview(sheet));
    }
    await writeFile(join(temp, "Read me first.txt"), printNote(number, sheets, made), "utf8");
    await replaceFolder(temp, printJobFiles(number));

    const record: JobSheet[] = sheets.map((sheet, index) => ({
      paper: sheet.paper,
      file: files[index],
      contents: sheetContents(sheet),
      orders: sheetOrders(sheet),
    }));
    job = await updatePrintJob(number, (now) => ({
      ...now,
      sheets: record,
      sheetsAt: made.toISOString(),
      error: undefined,
    }));
    if (!job) return;
  }

  report("Marking the orders ready");
  for (const order of await jobOrders(job)) await settleOrder(order);
}

/** Its prints are on finished sheets: the order is done, and its pooled files can go. */
async function settleOrder(order: StudioOrder): Promise<void> {
  const used: string[] = [];
  for (const item of order.items) {
    if (item.status !== "pooled") continue;
    item.status = "done";
    item.prints = item.prints?.map((print) => ({ ...print, sheeted: print.copies }));
    used.push(...(item.prints ?? []).map((print) => print.file));
  }
  if (used.length > 0) await save(order);
  // An order Shopify already has as ready is left alone.
  if (order.status !== "done") await finishOrder(order);
  await Promise.all(used.map(deletePooled));
}
