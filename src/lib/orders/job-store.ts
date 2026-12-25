import "server-only";

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { PaperId } from "@/lib/orders/pieces";
import { WORKSPACE, writeJsonAtomic } from "@/lib/pipeline/paths";

/**
 * Print jobs: the orders that are processed together, and the sheets they made.
 *
 * One folder per job under workspace/print-jobs/<number>/:
 *
 *   job.json   which orders are in it, and its sheets once they are made
 *   files/     its PDFs, one per paper size
 *   previews/  a small picture of each sheet, for the screen
 *
 * The job says which orders are its own; an order does not know its job. The
 * worker keeps an order in memory while it prepares it and writes it back at
 * every step, so a note of the job on the order could be overwritten.
 */

export const PRINT_JOBS_DIR = join(WORKSPACE, "print-jobs");

export type JobSheet = {
  paper: PaperId;
  /** "2 × A4". */
  contents: string;
  /** Order numbers on it. */
  orders: string[];
};

/** One paper size's sheets, a page each, in the order the job lists them. */
export type JobPdf = {
  paper: PaperId;
  /** Inside `files/`: "Litwalls job 0007 - 13x19.pdf". */
  file: string;
  pages: number;
  bytes: number;
};

export type PrintJob = {
  number: number;
  createdAt: string;
  orderIds: string[];
  /** Cancelled or deleted: its orders went back, and the number is never used again. */
  cancelled?: boolean;
  /** Set, together, once every sheet is made. */
  sheets?: JobSheet[];
  sheetsAt?: string;
  /** Missing on a job made when its sheets were JPEGs in a ZIP. */
  pdfs?: JobPdf[];
  /** What went wrong with the job itself, rather than with one of its orders. */
  error?: string;
};

/** "0007", as it is shown and named on disk. */
export function jobName(number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Not a job number: ${number}`);
  return String(number).padStart(4, "0");
}

export function printJobDir(number: number): string {
  return join(PRINT_JOBS_DIR, jobName(number));
}

export function printJobFiles(number: number): string {
  return join(printJobDir(number), "files");
}

export function printJobPreviews(number: number): string {
  return join(printJobDir(number), "previews");
}

export function sheetPreviewFile(number: number, index: number): string {
  return join(printJobPreviews(number), `${index + 1}.jpg`);
}

export async function readPrintJob(number: number): Promise<PrintJob | null> {
  try {
    return JSON.parse(await readFile(join(printJobDir(number), "job.json"), "utf8")) as PrintJob;
  } catch {
    return null;
  }
}

export async function writePrintJob(job: PrintJob): Promise<void> {
  await writeJsonAtomic(join(printJobDir(job.number), "job.json"), job);
}

/** Every job, cancelled ones included, newest first. */
export async function listPrintJobs(): Promise<PrintJob[]> {
  let names: string[];
  try {
    names = await readdir(PRINT_JOBS_DIR);
  } catch {
    return [];
  }
  const jobs = await Promise.all(
    names.filter((name) => /^\d{4,}$/.test(name)).map((name) => readPrintJob(Number(name))),
  );
  return jobs
    .filter((job): job is PrintJob => job !== null)
    .sort((a, b) => b.number - a.number);
}

const holder = globalThis as typeof globalThis & { __litwallsPrintJobLock?: Promise<unknown> };

/**
 * One change to the jobs at a time, so two quick presses cannot put an order in
 * two jobs or give two jobs one number.
 */
export function withPrintJobs<T>(change: () => Promise<T>): Promise<T> {
  const turn = (holder.__litwallsPrintJobLock ?? Promise.resolve()).then(change, change);
  holder.__litwallsPrintJobLock = turn.catch(() => undefined);
  return turn;
}

/** Change a job's record, starting from what is on disk now. */
export function updatePrintJob(
  number: number,
  change: (job: PrintJob) => PrintJob,
): Promise<PrintJob | null> {
  return withPrintJobs(async () => {
    const job = await readPrintJob(number);
    if (!job) return null;
    const next = change(job);
    await writePrintJob(next);
    return next;
  });
}
