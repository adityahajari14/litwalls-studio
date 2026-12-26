/**
 * Make the print files of the posters `find:soft` found again, sharp, and
 * replace them on Google Drive.
 *
 *   npm run redo:soft -- --preview            make them, touch nothing on Drive
 *   npm run redo:soft                         make them and replace them
 *   ... --limit 5                             only the first five left to do
 *   ... --only <folder id>,<folder id>        only these
 *
 * For each poster folder in workspace/soft-posters.json:
 *   1. its original is run through the upscale model;
 *   2. each print file is laid over the original to find the crop it was cut
 *      with, and cut again the same way from the upscaled one;
 *   3. the new files are checked: the same picture, and sharper;
 *   4. the old files are copied to a backup folder on Drive;
 *   5. the new ones replace them in place, so every link still works.
 *
 * A poster that fails a check is left as it is and listed at the end. Safe to
 * stop and start again: what is done is kept in workspace/redo-soft.json.
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

import { downloadFile, listAll } from "@/lib/drive/files";
import { driveFetch, must, replaceKeepingOld, type ReplaceState } from "@/lib/drive/replace";
import { measureOversize } from "@/lib/image/detail";
import { findCrop, reshapeCrop, type FoundCrop } from "@/lib/image/find-crop";
import { finishPrintFile } from "@/lib/image/print-output";
import { WORKSPACE, writeJsonAtomic } from "@/lib/pipeline/paths";
import { dpiBySize } from "@/lib/pipeline/stages/probe";
import { buildMaster } from "@/lib/pipeline/stages/upscale";
import { aspectFor, printDpi, SIZE_IDS, targetPixels } from "@/lib/print/sizes";

const API = "https://www.googleapis.com/drive/v3";
const LIST = join(WORKSPACE, "soft-posters.json");
const STATE = join(WORKSPACE, "redo-soft.json");
const DIR = join(WORKSPACE, "redo-soft");
const PREVIEWS = join(DIR, "preview");

/** Posters in hand at once. The model runs one at a time whatever this is. */
const AT_ONCE = 3;
/** Under this the print was not simply cut from the original. */
const SAME_PICTURE = 0.97;
/**
 * A size cut to an older shape was stretched a little to fit it, so it lies
 * over the original only roughly. That is still the same picture: it takes its
 * crop from the poster's other sizes.
 */
const STRETCHED = 0.9;

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const PREVIEW = args.includes("--preview");
const LIMIT = Number(option("--limit") ?? Infinity);
const ONLY = option("--only")?.split(",");

type DriveFile = {
  id: string;
  name: string;
  size?: string;
  md5Checksum?: string;
  thumbnailLink?: string;
};
type PosterState = {
  title: string;
  status: "working" | "done" | "left alone";
  reason?: string;
  softness?: { before: number; after: number };
  files: Record<string, ReplaceState>;
};

/** A poster to leave as it is, rather than something to try again. */
class LeaveAlone extends Error {}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw cause;
  }
}

const state = await readJson<Record<string, PosterState>>(STATE, {});
let saving: Promise<unknown> = Promise.resolve();
/** One write at a time, each of the latest state. */
function save(): Promise<unknown> {
  if (PREVIEW) return Promise.resolve();
  saving = saving.then(() => writeJsonAtomic(STATE, state));
  return saving;
}

/** The print as it is now, only as large as finding its crop needs. */
async function printPreview(file: DriveFile, path: string): Promise<string | Buffer> {
  if (file.thumbnailLink) {
    try {
      const response = await driveFetch(file.thumbnailLink.replace(/=s\d+$/, "=s1600"));
      const image = Buffer.from(await response.arrayBuffer());
      const { width = 0, height = 0 } = await sharp(image).metadata();
      if (Math.max(width, height) >= 1200) return image;
    } catch {
      // No usable preview: the file itself will do.
    }
  }
  must(await downloadFile(file.id, path));
  return path;
}

const masters = new Map<string, Promise<{ path: string; source: string }>>();

/** The upscaled original. Posters filed twice share one. */
function masterFor(original: DriveFile): Promise<{ path: string; source: string }> {
  const key = original.md5Checksum ?? original.id;
  let made = masters.get(key);
  if (!made) {
    made = (async () => {
      const source = join(DIR, `${key}-${original.name}`);
      const path = join(DIR, `${key}.master.png`);
      const isThere = await stat(path).then(() => true, () => false);
      if (!(await stat(source).then((s) => s.size === Number(original.size), () => false))) {
        must(await downloadFile(original.id, source));
      }
      if (!isThere) {
        const { width, height } = (await sharp(source, { limitInputPixels: false }).metadata()).autoOrient;
        const half = `${path}.part.png`;
        const { upscaled } = await buildMaster({
          source,
          master: half,
          width,
          height,
          worstDpi: Math.min(...Object.values(dpiBySize({ width, height }, "normal"))),
          label: original.name,
        });
        if (!upscaled) {
          await rm(half, { force: true });
          throw new LeaveAlone("the original measures sharp, so there is nothing to upscale");
        }
        await rename(half, path);
      }
      return { path, source };
    })();
    masters.set(key, made);
  }
  return made;
}

type NewPrint = { sizeId: (typeof SIZE_IDS)[number]; file: DriveFile; path: string };

async function redo(folderId: string, title: string): Promise<void> {
  const known = state[folderId];
  const poster: PosterState = known ?? { title, status: "working", files: {} };
  poster.status = "working";
  delete poster.reason;

  const files = must(
    await listAll<DriveFile>(
      `'${folderId}' in parents and mimeType contains 'image/' and trashed = false`,
      "id,name,size,md5Checksum,thumbnailLink",
    ),
  );
  const originals = files.filter((f) => f.name.startsWith("original."));
  if (originals.length !== 1) throw new LeaveAlone(`its folder has ${originals.length} originals`);
  const prints = SIZE_IDS.flatMap((sizeId) =>
    files.filter((f) => f.name === `${sizeId}.png`).map((file) => ({ sizeId, file })),
  );
  if (prints.length === 0) throw new LeaveAlone("its folder has no print files");
  if (new Set(prints.map((p) => p.sizeId)).size !== prints.length) {
    throw new LeaveAlone("its folder has the same print size twice");
  }

  const todo = prints.filter((p) => !poster.files[p.file.name]?.replaced);
  if (todo.length === 0) {
    poster.status = "done";
    state[folderId] = poster;
    await save();
    return;
  }
  const { path: master, source } = await masterFor(originals[0]);
  const size = await sharp(master).metadata();

  const made: NewPrint[] = [];
  const scratch: string[] = [];
  try {
    const found: { sizeId: NewPrint["sizeId"]; file: DriveFile; before: string | Buffer; crop: FoundCrop }[] = [];
    for (const { sizeId, file } of todo) {
      const old = join(DIR, `${folderId}-${sizeId}.old.png`);
      scratch.push(old);
      const before = await printPreview(file, old);
      found.push({ sizeId, file, before, crop: await findCrop(source, before) });
    }
    const surest = found.reduce((a, b) => (b.crop.match > a.crop.match ? b : a), found[0]);
    for (const { sizeId, file, before, crop: own } of found) {
      const stretched = own.match < SAME_PICTURE && own.match >= STRETCHED && surest.crop.match >= SAME_PICTURE;
      if (own.match < SAME_PICTURE && !stretched) {
        throw new LeaveAlone(
          `its ${sizeId} file is not a plain crop of its original (match ${own.match.toFixed(3)})`,
        );
      }
      const crop = stretched ? surest.crop : own;
      if (stretched) {
        console.log(`  ${title}: ${sizeId} was stretched (match ${own.match.toFixed(3)}), cut like ${surest.sizeId}`);
      }
      const target = targetPixels(sizeId, crop.width * size.width! > crop.height * size.height! ? "landscape" : "portrait");
      const aspect = target.width > target.height ? 1 / aspectFor(sizeId) : aspectFor(sizeId);
      const path = join(PREVIEW ? PREVIEWS : DIR, `${folderId}-${sizeId}.png`);
      if (!PREVIEW) scratch.push(path);
      await finishPrintFile(
        sharp(master)
          .extract(reshapeCrop(crop, { width: size.width!, height: size.height! }, aspect))
          .resize(target.width, target.height, { kernel: "lanczos3", fit: "fill" }),
        { density: printDpi(sizeId) },
      )
        .png({ compressionLevel: 6 })
        .toFile(path);

      // Laid over the print it replaces, the new one has to fill it.
      const check = await findCrop(path, before).catch(() => null);
      if (!check || check.match < (stretched ? STRETCHED : SAME_PICTURE) || Math.min(check.width, check.height) < 0.97) {
        throw new LeaveAlone(`the new ${sizeId} does not line up with the old one`);
      }
      made.push({ sizeId, file, path });
      if (PREVIEW && typeof before !== "string") {
        await writeFile(join(PREVIEWS, `${folderId}-${sizeId}.old.jpg`), before);
      }
    }

    const a4 = made.find((m) => m.sizeId === "A4");
    if (a4) {
      const listed = soft.find((p) => p.link.endsWith(folderId))!.oversize;
      const after = await measureOversize(a4.path);
      if (after >= listed) throw new LeaveAlone(`upscaling did not make it sharper (${after})`);
      poster.softness = { before: listed, after };
    }
    if (PREVIEW) return;

    state[folderId] = poster;
    await replaceKeepingOld({
      folderId,
      title,
      files: made.map(({ file, path }) => ({ file, localPath: path })),
      states: poster.files,
      save,
    });
    poster.status = "done";
    await save();
  } finally {
    await Promise.all(scratch.map((path) => rm(path, { force: true })));
  }
}

const { soft } = await readJson<{ soft: { title: string; link: string; split: boolean; oversize: number }[] }>(
  LIST,
  { soft: [] },
);
if (soft.length === 0) throw new Error("Nothing on the list. Run `npm run find:soft` first.");

const waiting = soft
  .filter((p) => !p.split)
  .map((p) => ({ folderId: p.link.split("/").pop()!, title: p.title.replace(/&amp;/g, "&") }))
  .filter((p) => (ONLY ? ONLY.includes(p.folderId) : true))
  // Named on the command line, one that was left alone is tried again.
  .filter((p) => PREVIEW || !(ONLY ? ["done"] : ["done", "left alone"]).includes(state[p.folderId]?.status))
  .slice(0, LIMIT);

const { storageQuota: quota } = await (await driveFetch(`${API}/about?fields=storageQuota`)).json();
const free = quota.limit ? (Number(quota.limit) - Number(quota.usage)) / 1e9 : Infinity;
console.log(`${waiting.length} posters to redo. Free space on Drive: ${free === Infinity ? "unlimited" : `${free.toFixed(1)} GB`}`);

await mkdir(PREVIEW ? PREVIEWS : DIR, { recursive: true });
const failed: string[] = [];
const leftAlone: string[] = [];
let done = 0;
const started = Date.now();

async function worker(queue: typeof waiting) {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { folderId, title } = next;
    let note = "ok";
    try {
      await redo(folderId, title);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      note = reason;
      if (cause instanceof LeaveAlone) {
        leftAlone.push(`${title}: ${reason}`);
        state[folderId] = { ...(state[folderId] ?? { title, files: {} }), status: "left alone", reason };
        await save();
      } else {
        failed.push(`${title}: ${reason}`);
        // Drive being full fails the rest the same way.
        if (/storageQuotaExceeded/.test(reason)) queue.length = 0;
      }
    }
    done += 1;
    const each = (Date.now() - started) / 1000 / done;
    console.log(
      `${done}/${waiting.length} ${title} (${folderId}): ${note}. About ${Math.round((each * (waiting.length - done)) / 60)} min left`,
    );
  }
}

const queue = [...waiting];
await Promise.all(Array.from({ length: AT_ONCE }, () => worker(queue)));
await saving;

console.log(`\n${done - failed.length - leftAlone.length} ${PREVIEW ? "made" : "replaced"}, ${leftAlone.length} left alone, ${failed.length} failed`);
for (const line of leftAlone) console.log(`  left alone - ${line}`);
for (const line of failed) console.log(`  failed (run again) - ${line}`);
// The model's process would keep this one open.
process.exit(failed.length ? 1 : 0);
