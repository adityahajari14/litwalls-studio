import "server-only";

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import sharp from "sharp";

import { maxRectSize, toPixelRect } from "@/lib/image/crop-rect";
import { cropTargetAspect, resolveCrop } from "@/lib/print/crop-plan";
import { printOrientation } from "@/lib/print/orientation";
import { finishPrintFile, PRINT_JPEG } from "@/lib/image/print-output";
import { ensureDir, jobAsset, jobDir } from "@/lib/pipeline/paths";
import { MASTER_FILE } from "@/lib/pipeline/stages/upscale";
import {
  isLowRes,
  printDpi,
  sizeIdsFor,
  targetPanelPixels,
  targetPixels,
} from "@/lib/print/sizes";
import { panelFileStem, panelRects, PANEL_INDICES } from "@/lib/print/split";
import type {
  NormRect,
  PosterJob,
  RenderedAsset,
  SizeId,
} from "@/lib/print/types";

/**
 * Cut print-ready files for every size, and for every panel of a split poster.
 *
 * Order of operations is load-bearing for splits: the master is cropped to the
 * SIZE's aspect first, and only then sliced into three strips. Cropping each
 * panel independently would let them drift apart by a pixel or two, and a
 * triptych whose seams do not line up on the wall is scrap paper.
 */

/**
 * The crop to use for a size. Delegates to the pure `resolveCrop`, which the
 * review screen's editor also uses, so the two cannot disagree.
 */
export function cropForSize(
  job: PosterJob,
  sizeId: SizeId,
  source: { width: number; height: number },
): NormRect {
  return resolveCrop(job, sizeId, source).rect;
}

/**
 * The real density of a size's print file once the crop is taken into
 * account. `probe.dpiBySize` assumes the largest window of the size's shape;
 * a crop zoomed to 80% feeds the sheet 80% of those pixels.
 */
function croppedDpi(job: PosterJob, sizeId: SizeId, region: NormRect): number {
  const full = job.probe!.dpiBySize[sizeId];
  const source = { width: job.probe!.width, height: job.probe!.height };
  const max = maxRectSize(
    source.width / source.height,
    cropTargetAspect(job, sizeId),
  );
  const scale = Math.min(1, region.height / max.height, region.width / max.width);
  return Math.round(full * Math.max(scale, 0));
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/**
 * Render one file: extract a region of the master and resize it to the target.
 *
 * `fit: "fill"` is deliberate — the region was computed to the exact target
 * aspect, so there is nothing to letterbox or crop further, and "fill" avoids
 * sharp silently adjusting dimensions by a pixel.
 */
async function renderOne(options: {
  masterPath: string;
  outPath: string;
  region: NormRect;
  source: { width: number; height: number };
  target: { width: number; height: number };
  /** The file's real print density, for the JPEG density tag. */
  density: number;
}): Promise<{ width: number; height: number; bytes: number }> {
  const px = toPixelRect(options.region, options.source);

  const rendered = sharp(options.masterPath)
    .extract({
      left: px.left,
      top: px.top,
      width: px.width,
      height: px.height,
    })
    .resize(options.target.width, options.target.height, {
      kernel: "lanczos3",
      fit: "fill",
    });

  // Sharpen, tag the real print density and keep the colour profile. Without
  // this the file left here claiming 72dpi with its ICC profile discarded.
  await finishPrintFile(rendered, { density: options.density })
    .jpeg(PRINT_JPEG)
    .toFile(options.outPath);

  const [meta, stats] = await Promise.all([
    sharp(options.outPath).metadata(),
    stat(options.outPath),
  ]);

  return {
    width: meta.width ?? options.target.width,
    height: meta.height ?? options.target.height,
    bytes: stats.size,
  };
}

/**
 * Render a rendered print file again as lossless PNG, for archiving to Drive.
 *
 * The same crop, the same pixel dimensions, the same sharpening and the same
 * colour profile and density tag as the JPEG in `sizes/` — only the encoding
 * differs. Cut from the master rather than by re-reading the JPEG, which would
 * carry the JPEG's compression artifacts into the "lossless" file.
 *
 * Done on demand instead of for every poster at crop time: the JPEGs are what
 * the review screen and the mockups use, and lossless files of this size are
 * only ever wanted once, at the moment they are filed away.
 */
export async function renderLosslessPrintFile(
  job: PosterJob,
  asset: RenderedAsset,
  outPath: string,
): Promise<void> {
  if (!job.probe) throw new Error("rendering requires a completed probe");

  const px = toPixelRect(asset.crop, {
    width: job.probe.width,
    height: job.probe.height,
  });

  const rendered = sharp(jobAsset(job.batchId, job.id, MASTER_FILE))
    .extract({
      left: px.left,
      top: px.top,
      width: px.width,
      height: px.height,
    })
    .resize(asset.width, asset.height, { kernel: "lanczos3", fit: "fill" });

  await finishPrintFile(rendered, { density: printDpi(asset.sizeId) })
    .png({ compressionLevel: 6 })
    .toFile(outPath);
}

export async function cropAll(job: PosterJob): Promise<RenderedAsset[]> {
  if (!job.probe) throw new Error("crop requires a completed probe");

  const masterPath = jobAsset(job.batchId, job.id, MASTER_FILE);
  const source = { width: job.probe.width, height: job.probe.height };
  // One shared answer, from one shared function: `cropForSize` computes the
  // crop's aspect from this same orientation, and `renderOne` fills that crop
  // into these pixels without letterboxing. The two disagreeing is silent
  // distortion, not an error, so they are not allowed to be derived twice.
  const orientation = printOrientation(job);

  await ensureDir(`${jobDir(job.batchId, job.id)}/sizes`);

  const assets: RenderedAsset[] = [];

  for (const sizeId of sizeIdsFor(job.kind)) {
    const region = cropForSize(job, sizeId, source);
    const dpi = croppedDpi(job, sizeId, region);

    if (job.kind === "split3") {
      // Panels are always portrait sheets, whatever the source's orientation.
      const target = targetPanelPixels(sizeId);
      // All three panels derive from ONE parent rect, so their seams cannot
      // drift. See print/split.ts.
      const panels = panelRects(region);

      for (const panel of PANEL_INDICES) {
        const relPath = `sizes/${panelFileStem(sizeId, panel)}.jpg`;
        const outPath = jobAsset(job.batchId, job.id, relPath);
        const rect = panels[panel - 1];

        const result = await renderOne({
          masterPath,
          outPath,
          region: rect,
          source,
          target,
          density: printDpi(sizeId),
        });

        assets.push({
          sizeId,
          panel,
          relPath,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
          dpi,
          lowRes: isLowRes(dpi),
          crop: rect,
          sha256: await sha256(outPath),
        });
      }
    } else {
      const target = targetPixels(sizeId, orientation);
      const relPath = `sizes/${sizeId}.jpg`;
      const outPath = jobAsset(job.batchId, job.id, relPath);

      const result = await renderOne({
        masterPath,
        outPath,
        region,
        source,
        target,
        density: printDpi(sizeId),
      });

      assets.push({
        sizeId,
        panel: null,
        relPath,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        dpi,
        lowRes: isLowRes(dpi),
        crop: region,
        sha256: await sha256(outPath),
      });
    }
  }

  return assets;
}

/** Sizes whose rendered files are stale because the crop changed. */
export function staleSizes(job: PosterJob): SizeId[] {
  return sizeIdsFor(job.kind).filter((sizeId) => {
    const rendered = job.assets.filter((a) => a.sizeId === sizeId);
    if (rendered.length === 0) return true;

    const override = job.cropOverrides[sizeId];
    if (!override) return false;

    // A split's first panel starts at the parent crop's origin, so comparing
    // against the override's x works for both kinds.
    const first = rendered[0];
    return (
      Math.abs(first.crop.x - override.x) > 1e-9 ||
      Math.abs(first.crop.y - override.y) > 1e-9
    );
  });
}
