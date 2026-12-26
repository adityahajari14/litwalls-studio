import "server-only";

import { rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

import { finishPrintFile, PRINT_SHARPEN } from "@/lib/image/print-output";
import { centredCover, cropPixels, parseCropNote } from "@/lib/orders/crop-note";
import { PRINT_DPI, printLayout, type PhotoFormat } from "@/lib/orders/photo-formats";
import { ensureDir } from "@/lib/pipeline/paths";
import { buildMaster } from "@/lib/pipeline/stages/upscale";
import { orientationOf } from "@/lib/print/orientation";
import {
  DPI_FLOOR,
  DPI_HARD_FLOOR,
  dpiFor,
  printDpi,
  targetPanelPixels,
  targetPixels,
} from "@/lib/print/sizes";
import { panelFileStem, PANEL_COUNT, PANEL_INDICES } from "@/lib/print/split";
import type { SizeId } from "@/lib/print/types";

/**
 * Turns one customer photo into print-ready files at the size they bought —
 * and only that size.
 *
 * A poster gets one file. A split poster gets three panel files, each a full
 * sheet of the chosen size, cut from one photo that spans all three.
 *
 * The steps:
 *   1. Apply the crop, when the storefront could not bake it into the file.
 *   2. Trim to the print's exact shape. The storefront already crops to that
 *      shape, so this normally removes nothing.
 *   3. Enlarge only as far as THIS size needs, in the way that keeps what is in
 *      the photo (see `PhotoUpscale`), then cut to the exact pixel size.
 *   4. Sharpen lightly and tag the real print density (PNG, lossless).
 */

export type OrderRenderInput = {
  sourcePath: string;
  /** Scratch space for intermediates; emptied before this returns. */
  workDir: string;
  /** Where the finished print files are written. */
  outDir: string;
  sizeId: SizeId;
  kind: "poster" | "split";
  /** The "Crop" note from the order line, if the storefront left one. */
  crop?: string;
  label: string;
};

export type OrderRenderResult = {
  files: { path: string; name: string }[];
  warnings: string[];
  upscaled: boolean;
  /** The size of the finished sheet, for the whole poster or one panel. */
  sheet: { width: number; height: number };
};

/**
 * A photo that passed on its pixel count but was enlarged before it reached us.
 * Nothing to say when the pixel count already raised a warning.
 */
function enlargedWarning(worstDpi: number, oversize: number): string[] {
  const real = Math.round(worstDpi / oversize);
  if (worstDpi < DPI_FLOOR || real >= DPI_HARD_FLOOR) return [];
  return [
    `This photo was enlarged before upload: about ${real} dpi of real detail at this size. It may print soft.`,
  ];
}

/** How far the photo's shape may be off the print's before it is worth a mention. */
const SHAPE_TOLERANCE = 0.03;

/**
 * Steps 1 and 2: the crop and the trim. Writes `framedPath`, a lossless PNG of
 * exactly the print's shape, and says how big the finished sheet will be.
 *
 * Exported for testing: it is where a wrong turn (a rotation applied the wrong
 * way, EXIF read twice) would print someone's photo sideways.
 */
export async function frameArtwork(options: {
  sourcePath: string;
  croppedPath: string;
  framedPath: string;
  sizeId: SizeId;
  kind: "poster" | "split";
  crop?: string;
}): Promise<{
  framedSize: { width: number; height: number };
  /** One sheet (a poster) or one panel (a split), in pixels. */
  sheet: { width: number; height: number };
  /** The whole print: the sheet, or three panels across. */
  target: { width: number; height: number };
  warnings: string[];
}> {
  const { sizeId, kind } = options;
  let sheet = { width: 0, height: 0 };
  let target = { width: 0, height: 0 };

  const framed = await frameToShape({
    sourcePath: options.sourcePath,
    croppedPath: options.croppedPath,
    framedPath: options.framedPath,
    crop: options.crop,
    // The print's shape. A poster follows the photo's orientation; a split is
    // always three portrait sheets side by side.
    shapeFor: (current) => {
      sheet =
        kind === "split" ? targetPanelPixels(sizeId) : targetPixels(sizeId, orientationOf(current));
      target =
        kind === "split" ? { width: sheet.width * PANEL_COUNT, height: sheet.height } : sheet;
      return target;
    },
  });

  return { framedSize: framed.framedSize, sheet, target, warnings: framed.warnings };
}

/**
 * The crop and the trim for any print: apply EXIF, then the crop note, then cut
 * the biggest centred area of the shape `shapeFor` asks for. Writes
 * `framedPath`, a lossless PNG of exactly that shape.
 *
 * `shapeFor` is told the photo's size after the crop, because a poster's
 * orientation follows the photo while a bordered print's window does not.
 */
export async function frameToShape(options: {
  sourcePath: string;
  croppedPath: string;
  framedPath: string;
  crop?: string;
  shapeFor: (current: { width: number; height: number }) => { width: number; height: number };
}): Promise<{
  framedSize: { width: number; height: number };
  warnings: string[];
}> {
  const { sourcePath, croppedPath, framedPath } = options;
  const warnings: string[] = [];

  // The image as it displays (EXIF turned in), then the crop note.
  const meta = await sharp(sourcePath).metadata();
  if (!meta.width || !meta.height) throw new Error("The artwork file is not a readable image.");
  const turned = (meta.orientation ?? 1) >= 5;
  const shown = {
    width: turned ? meta.height : meta.width,
    height: turned ? meta.width : meta.height,
  };

  const note = parseCropNote(options.crop);
  if (options.crop && !note) {
    warnings.push("The crop note could not be read, so the photo was trimmed to the centre.");
  }

  let current = sourcePath;
  let currentSize = shown;

  if (note) {
    const rotated =
      note.rotation % 180 === 0 ? shown : { width: shown.height, height: shown.width };
    const area = cropPixels(note.rect, rotated);

    let pipeline = sharp(sourcePath).autoOrient();
    if (note.rotation) pipeline = pipeline.rotate(note.rotation);
    await pipeline.extract(area).withMetadata().png({ compressionLevel: 1 }).toFile(croppedPath);

    current = croppedPath;
    currentSize = { width: area.width, height: area.height };
  }

  const target = options.shapeFor(currentSize);
  const aspect = target.width / target.height;

  const area = centredCover(currentSize, aspect);
  const off = Math.abs(currentSize.width / currentSize.height / aspect - 1);
  if (off > SHAPE_TOLERANCE) {
    warnings.push(
      `The photo is ${Math.round(off * 100)}% off the shape of this print, so its edges were trimmed.`,
    );
  }

  // From the file it came from: a cropped intermediate is already upright, the
  // original still needs its EXIF orientation applied.
  await (current === sourcePath ? sharp(sourcePath).autoOrient() : sharp(current))
    .extract(area)
    .withMetadata()
    .png({ compressionLevel: 1 })
    .toFile(framedPath);

  return { framedSize: { width: area.width, height: area.height }, warnings };
}

export async function renderOrderPhoto(input: OrderRenderInput): Promise<OrderRenderResult> {
  const { sourcePath, workDir, outDir, sizeId, kind, label } = input;

  await ensureDir(workDir);
  await ensureDir(outDir);

  const framed = join(workDir, "framed.png");
  const cropped = join(workDir, "cropped.png");
  const master = join(workDir, "master.png");

  try {
    const { framedSize, sheet, target, warnings } = await frameArtwork({
      sourcePath,
      croppedPath: cropped,
      framedPath: framed,
      sizeId,
      kind,
      crop: input.crop,
    });

    // 3. Judge the photo against the one size bought: for a split, one panel's share.
    const measured =
      kind === "split"
        ? { width: framedSize.width / PANEL_COUNT, height: framedSize.height }
        : framedSize;
    const worstDpi = dpiFor(sizeId, measured);

    if (worstDpi < DPI_HARD_FLOOR) {
      warnings.push(
        `Very low resolution: about ${worstDpi} dpi at this size before upscaling. It will print soft.`,
      );
    } else if (worstDpi < DPI_FLOOR) {
      warnings.push(`Small photo: about ${worstDpi} dpi at this size, so it was enlarged.`);
    }

    const { upscaled, oversize } = await buildMaster({
      source: framed,
      master,
      width: framedSize.width,
      height: framedSize.height,
      worstDpi,
      label,
      photo: "kept",
    });
    warnings.push(...enlargedWarning(worstDpi, oversize));

    // 4. Cut to the exact size and write the print files.
    const density = printDpi(sizeId);
    const files: OrderRenderResult["files"] = [];

    if (kind === "poster") {
      const name = `${sizeId}.png`;
      const path = join(outDir, name);
      await finishPrintFile(
        sharp(master).resize(target.width, target.height, { kernel: "lanczos3", fit: "fill" }),
        { density },
      )
        .png({ compressionLevel: 6 })
        .toFile(path);
      files.push({ path, name });
    } else {
      for (const panel of PANEL_INDICES) {
        const name = `${panelFileStem(sizeId, panel)}.png`;
        const path = join(outDir, name);
        await finishPrintFile(
          sharp(master)
            .resize(target.width, target.height, { kernel: "lanczos3", fit: "fill" })
            .extract({
              left: (panel - 1) * sheet.width,
              top: 0,
              width: sheet.width,
              height: sheet.height,
            }),
          { density },
        )
          .png({ compressionLevel: 6 })
          .toFile(path);
        files.push({ path, name });
      }
    }

    return { files, warnings, upscaled, sheet };
  } finally {
    await Promise.all(
      [framed, cropped, master, `${master}.icc`].map((path) =>
        rm(path, { force: true }).catch(() => undefined),
      ),
    );
  }
}

/* ------------------------------------------------------- bordered photo prints */

export type PhotoPrintInput = {
  sourcePath: string;
  /** Scratch space for intermediates; emptied before this returns. */
  workDir: string;
  /** The finished print: the whole paper, border included, as a PNG. */
  outPath: string;
  format: PhotoFormat;
  crop?: string;
  label: string;
};

/**
 * One photo on its bordered paper, at true size and 300 dpi.
 *
 * The storefront framed the customer's photo to the WINDOW inside the border,
 * so that is the shape it is cut to here; the result is then set on a white
 * sheet of the real paper size. The photo is judged (and upscaled) against the
 * window's physical size, since that is the part of the print it has to fill.
 */
export async function renderPhotoPrint(
  input: PhotoPrintInput,
): Promise<{ warnings: string[]; upscaled: boolean }> {
  const { sourcePath, workDir, outPath, format, label } = input;
  const layout = printLayout(format);

  await ensureDir(workDir);
  await ensureDir(join(outPath, ".."));

  const framed = join(workDir, "framed.png");
  const cropped = join(workDir, "cropped.png");
  const master = join(workDir, "master.png");

  try {
    const { framedSize, warnings } = await frameToShape({
      sourcePath,
      croppedPath: cropped,
      framedPath: framed,
      crop: input.crop,
      shapeFor: () => layout.window,
    });

    // The photo's density across the window it has to fill.
    const worstDpi = Math.round(
      Math.min(
        framedSize.width / (layout.windowMm.width / 25.4),
        framedSize.height / (layout.windowMm.height / 25.4),
      ),
    );
    if (worstDpi < DPI_HARD_FLOOR) {
      warnings.push(
        `Very low resolution: about ${worstDpi} dpi at this size before upscaling. It will print soft.`,
      );
    } else if (worstDpi < DPI_FLOOR) {
      warnings.push(`Small photo: about ${worstDpi} dpi at this size, so it was enlarged.`);
    }

    const { upscaled, oversize } = await buildMaster({
      source: framed,
      master,
      width: framedSize.width,
      height: framedSize.height,
      worstDpi,
      label,
      photo: "plain",
    });
    warnings.push(...enlargedWarning(worstDpi, oversize));

    // The window, in sRGB. It is built without the finishing step's "keep the
    // profile" so that a photo in a wider colour space is converted rather than
    // having its raw numbers pasted onto an sRGB sheet.
    const window = await sharp(master)
      .resize(layout.window.width, layout.window.height, { kernel: "lanczos3", fit: "fill" })
      .sharpen(PRINT_SHARPEN)
      .png({ compressionLevel: 1 })
      .toBuffer();

    await sharp({
      create: {
        width: layout.paper.width,
        height: layout.paper.height,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .composite([{ input: window, left: layout.window.x, top: layout.window.y }])
      .withMetadata({ density: PRINT_DPI })
      .png({ compressionLevel: 6 })
      .toFile(outPath);

    return { warnings, upscaled };
  } finally {
    await Promise.all(
      [framed, cropped, master, `${master}.icc`].map((path) =>
        rm(path, { force: true }).catch(() => undefined),
      ),
    );
  }
}
