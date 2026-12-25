import "server-only";

import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  jobName,
  printJobDir,
  printJobFiles,
  readPrintJob,
  sheetPreviewFile,
  updatePrintJob,
  type JobPdf,
  type JobSheet,
  type PrintJob,
} from "@/lib/orders/job-store";
import { finishOrder, save } from "@/lib/orders/lifecycle";
import { createPdf } from "@/lib/orders/pdf";
import { PRINT_DPI } from "@/lib/orders/photo-formats";
import { PAPER_IDS, PAPERS, PIECES, type PaperId, type PieceId } from "@/lib/orders/pieces";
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

/** "Litwalls job 0007 - 13x19.pdf": what the print provider gets. */
export function pdfFile(jobNumber: number, paper: PaperId): string {
  return `Litwalls job ${jobName(jobNumber)} - ${paper}.pdf`;
}

/**
 * A sheet's name in the PDF's page list. A 13 × 19 poster has no room for its
 * order number, so this is where it says whose it is, and that one sold without
 * a border still has to be trimmed: the paper's own edge is white.
 */
export function pageTitle(sheet: Sheet<PrintEntry>): string {
  const [first] = sheetPieces(sheet);
  if (!PIECES[first.piece].fullSheet) return `${sheetOrders(sheet).join(", ")} - ${sheetContents(sheet)}`;
  const { orderName, title, panel } = first.entry;
  return `${orderName} - ${title.replace(/\s*\|.*$/, "")}${panel ? ` (panel ${panel} of 3)` : ""}${
    first.piece.endsWith("-borderless") ? " (no border: trim to the picture)" : ""
  }`;
}

/** Draw every sheet, a page each, into one PDF per paper size. */
async function writePdfs(
  number: number,
  sheets: Sheet<PrintEntry>[],
  folder: string,
  report: (activity: string) => void,
): Promise<JobPdf[]> {
  const pdfs: JobPdf[] = [];
  let done = 0;

  for (const paper of PAPER_IDS) {
    const own = sheets.filter((sheet) => sheet.paper === paper);
    if (own.length === 0) continue;
    const { inches, pixels } = PAPERS[paper];
    const image = { width: pixels.width / PRINT_DPI, height: pixels.height / PRINT_DPI };
    const file = pdfFile(number, paper);

    const pdf = await createPdf(join(folder, file), file.replace(/\.pdf$/, ""));
    try {
      for (const sheet of own) {
        report(`Drawing sheet ${(done += 1)} of ${sheets.length}`);
        const png = await drawSheet(sheet, (entry) => poolAbsolutePath(entry.file));
        await pdf.add({ png, page: inches, image, title: pageTitle(sheet) });
      }
    } catch (cause) {
      await pdf.abandon();
      throw cause;
    }
    pdfs.push({ paper, file, pages: own.length, bytes: await pdf.finish() });
  }
  return pdfs;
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
    const temp = join(printJobDir(number), "files.tmp");
    await rm(temp, { recursive: true, force: true });

    await ensureDir(temp);
    const pdfs = await writePdfs(number, sheets, temp, report);
    for (const [index, sheet] of sheets.entries()) {
      const preview = sheetPreviewFile(number, index);
      await ensureDir(dirname(preview));
      await writeFile(preview, await drawPreview(sheet));
    }
    await replaceFolder(temp, printJobFiles(number));

    const record: JobSheet[] = sheets.map((sheet) => ({
      paper: sheet.paper,
      contents: sheetContents(sheet),
      orders: sheetOrders(sheet),
    }));
    job = await updatePrintJob(number, (now) => ({
      ...now,
      sheets: record,
      sheetsAt: made.toISOString(),
      pdfs,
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
