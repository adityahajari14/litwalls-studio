import "server-only";

import { access, rm, writeFile } from "node:fs/promises";
import sharp, { type Sharp } from "sharp";

import { measureOversize } from "@/lib/image/detail";
import { jobAsset } from "@/lib/pipeline/paths";
import { aiUpscale4x } from "@/lib/pipeline/stages/ai-upscale";
import { coverageFor, dpiBySize } from "@/lib/pipeline/stages/probe";
import { DPI_FLOOR, sizeIdsFor } from "@/lib/print/sizes";
import type { PosterJob, ProbeResult } from "@/lib/print/types";

/** Everything downstream reads this, upscaled or not, so there is one input path. */
export const MASTER_FILE = "master.png";

/**
 * Cap on how far we will resample.
 *
 * The model itself is fixed at 4x (see MODEL_SCALE). Past that, a source
 * still short of the floor gets a further Lanczos stretch on top of the AI
 * pass, up to this ceiling — real regenerated detail first, then a plain
 * resample for whatever gap remains, rather than pretending the model can
 * responsibly invent an 8x jump in a single pass. Beyond 8x total there is
 * too little real signal left in the source for even that combination to be
 * honest, and the low-res badge is the more truthful output at that point.
 */
const MAX_SCALE = 8;

/** The model's own fixed scale factor — see ai-upscale.ts. */
const MODEL_SCALE = 4;

/**
 * How far the model's output may be stretched to reach the target when its
 * input was shrunk further than a quarter of the target on purpose (see
 * `planUpscale`). Up to here the stretch is hard to find even at 100%; past
 * it the softness it adds starts to cost more than the cleaner input gained.
 */
const MAX_POST_STRETCH = 1.5;

/**
 * A source with enough pixels is still regenerated when it is oversized, but
 * only if the model would be fed at least this fraction of the detail the
 * source really holds. Regenerating from less would trade real detail for
 * invented detail, which is the wrong way round for a file that has it.
 */
const MIN_DETAIL_KEPT = 1 / 1.5;

/**
 * Gaussian blur, in pixels, applied to what the model is fed.
 *
 * The model sharpens every edge it is shown, and a compressed source is full
 * of edges that are not in the artwork: the outlines of JPEG blocks. Fed
 * those as they are, it draws them — a face a hundred pixels tall comes out
 * with a rectangle for a nose. Softened by this much, the block outlines drop
 * below what it treats as an edge while lettering and real contours, which
 * are far stronger, come back exactly as crisp. Measured on the same crops:
 * 0.4 leaves the rectangles, 0.6 most of the way there, 0.8 clean, and text
 * is indistinguishable from unblurred at all three.
 */
const MODEL_INPUT_BLUR = 0.8;

type Size = { width: number; height: number };

export type UpscalePlan =
  /** Dense enough as it stands: re-encode, change nothing. */
  | { kind: "keep" }
  /** Shrink to `modelInput`, run the 4x model, resample to `target`. */
  | { kind: "model"; target: Size; modelInput: Size };

/**
 * Decide what to feed the model and what size to finish at.
 *
 * PURE. `worstDpi` is the density at the most demanding size, from the
 * source's pixel count; `oversize` is how many times bigger the source is
 * than the detail on it (see `measureOversize`), 1 for a sharp one.
 *
 * The model's cost scales with its input pixels and its output is always 4x
 * its input, so the input is never larger than a quarter of the target: a
 * 2000x3000 source headed for ~3600x5400 would otherwise run as 8000x12000,
 * six times the tiles for pixels a Lanczos shrink then throws away. The model
 * regenerates its detail from the shrunk copy, which sharpens soft artwork
 * rather than preserving every source pixel.
 *
 * An oversized source goes further and is shrunk to the size its detail
 * really is. Blown-up artwork is blurred edges and enlarged JPEG blocks, and
 * the model was trained on sharp-but-small input: handed the blur it sharpens
 * the blur, and handed the blocks it draws them as texture. At its true size
 * the same file is a clean, crisp, small image, which is exactly what the
 * model is good at — and fewer pixels, so it is also quicker.
 *
 * The same reasoning catches a source that has the pixels but not the
 * detail. Its pixel count clears the floor, so it used to pass straight
 * through to print as soft as it arrived.
 */
export function planUpscale(source: {
  width: number;
  height: number;
  worstDpi: number;
  oversize: number;
}): UpscalePlan {
  const { width, height, worstDpi, oversize } = source;

  // 2% headroom: rounding the scale factor to integer target pixels, then
  // integer pixels again to a DPI ratio, can land a scale that was computed
  // to clear the floor EXACTLY a couple of DPI under it once both roundings
  // are through — verified against a wide sweep of source dimensions to be
  // the smallest margin that never leaves a shortfall.
  const toFloor = (DPI_FLOOR / worstDpi) * 1.02;

  if (worstDpi >= DPI_FLOOR) {
    // Enough pixels. Left alone unless they are mostly empty AND a quarter of
    // the target is still about all the detail there is to feed the model.
    const detailKept = (toFloor / MODEL_SCALE) * oversize;
    if (worstDpi / oversize >= DPI_FLOOR || detailKept < MIN_DETAIL_KEPT) {
      return { kind: "keep" };
    }
  }

  // Under 1 for an oversized source that already clears the floor: its
  // master is cut down to what print needs rather than kept at a size that
  // holds nothing extra.
  const scale = Math.min(toFloor, MAX_SCALE);
  const target = {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };

  // A quarter of the target lands the model's output on the target itself.
  // Smaller than that only for an oversized source, and only so far that the
  // stretch back up stays within MAX_POST_STRETCH.
  const fraction = Math.min(
    1,
    Math.max((MODEL_SCALE / scale) / oversize, 1 / MAX_POST_STRETCH),
  );
  // Never larger than the source: a target at or over 4x needs all of it,
  // and anything past that is the Lanczos stretch MAX_SCALE describes.
  const modelInput = {
    width: Math.min(width, Math.ceil((target.width / MODEL_SCALE) * fraction)),
    height: Math.min(height, Math.ceil((target.height / MODEL_SCALE) * fraction)),
  };

  return { kind: "model", target, modelInput };
}

/**
 * How a customer's own photo may be enlarged.
 *
 * The model redraws what it is shown. On poster art that is the point; on
 * someone's face it changes the person: eyes get narrower, glasses bend, skin
 * turns to plastic. Measured with a face matcher on 37 faces enlarged 2.5x, it
 * kept 0.83 of the likeness where plain enlarging kept 0.90.
 *
 *   - `plain`: resampled, nothing invented. For prints held in the hand.
 *   - `kept`: the same, plus a little of the model's finest detail, with
 *     everything the photo does hold put back from the photo itself. As true
 *     to the face as `plain`, and crisper on a large poster.
 */
export type PhotoUpscale = "plain" | "kept";

/** Up to this enlargement a photo is resampled whatever was asked for. */
const PLAIN_UP_TO = 2;

/** How much of the model's extra detail goes on top of a photo. */
const PHOTO_DETAIL = 0.5;

/**
 * Enlarge a photo without letting the model decide what is in it.
 *
 * The model's picture is brought down to the photo's own size and back up:
 * what that round trip loses is exactly the detail finer than the photo could
 * hold. Only that is added to the plain enlargement, at part strength.
 */
async function enlargePhoto(options: {
  source: string;
  master: string;
  size: Size;
  target: Size;
  mode: PhotoUpscale;
  iccPath: string | null;
}): Promise<void> {
  const { source, master, size, target, mode, iccPath } = options;
  const fill = { kernel: "lanczos3", fit: "fill" } as const;
  const upright = () => sharp(source).autoOrient().flatten({ background: "#ffffff" });
  const finish = (image: Sharp) =>
    (iccPath ? image.withIccProfile(iccPath) : image)
      .withMetadata()
      .png({ compressionLevel: 6 })
      .toFile(master);

  if (mode === "plain" || target.width / size.width <= PLAIN_UP_TO) {
    await finish(upright().resize(target.width, target.height, fill));
    return;
  }

  const inputPath = `${master}.oriented.png`;
  const aiPath = `${master}.ai4x.png`;
  try {
    await upright()
      .resize(
        Math.min(size.width, Math.ceil(target.width / MODEL_SCALE)),
        Math.min(size.height, Math.ceil(target.height / MODEL_SCALE)),
        fill,
      )
      .blur(MODEL_INPUT_BLUR)
      .png({ compressionLevel: 1 })
      .toFile(inputPath);
    await aiUpscale4x(inputPath, aiPath);

    const pixels = (image: Sharp) =>
      image.resize(target.width, target.height, fill).toColourspace("srgb").raw().toBuffer();
    const small = await sharp(aiPath)
      .resize(size.width, size.height, fill)
      .png({ compressionLevel: 1 })
      .toBuffer();
    const [photo, model, coarse] = await Promise.all([
      pixels(upright()),
      pixels(sharp(aiPath).removeAlpha()),
      pixels(sharp(small).removeAlpha()),
    ]);
    if (photo.length !== model.length || photo.length !== coarse.length) {
      throw new Error("the enlarged photo and the model's version differ in size");
    }
    for (let i = 0; i < photo.length; i++) {
      const value = photo[i] + PHOTO_DETAIL * (model[i] - coarse[i]);
      photo[i] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
    }
    await finish(sharp(photo, { raw: { ...target, channels: 3 }, limitInputPixels: false }));
  } finally {
    await Promise.all([rm(inputPath, { force: true }), rm(aiPath, { force: true })]);
  }
}

/**
 * Turn one source image into the master the print files are cut from,
 * resampling upward only when it is short of what the sizes need.
 *
 * `worstDpi` is the density at the most demanding size the caller will print,
 * from the source's pixel count. A batch poster is judged against every size it
 * will be cut at; a customer's order against the one size they bought.
 *
 * Not idempotent by itself — `upscale()` skips it when a master exists. The
 * master is written to `master`, a PNG.
 */
export async function buildMaster(options: {
  source: string;
  master: string;
  width: number;
  height: number;
  worstDpi: number;
  /** Only for the log line. */
  label: string;
  /** Set for a customer's own photo: how it may be enlarged. */
  photo?: PhotoUpscale;
}): Promise<{ upscaled: boolean; oversize: number }> {
  const { source, master, width, height, worstDpi, label } = options;
  const started = Date.now();
  const oversize = await measureOversize(source);
  // A photo with the pixels is left alone even when it measures soft: a phone's
  // blurred background or smoothed skin is what the photo looks like.
  const plan = planUpscale({ width, height, worstDpi, oversize: options.photo ? 1 : oversize });

  // ICC profile from the ORIGINAL source: the AI stage works in raw pixel
  // buffers, which carry no colour metadata, so it has to be reattached here
  // rather than relying on withMetadata() to carry it through automatically.
  // sharp only accepts an ICC profile as a filesystem path, never as bytes,
  // so a source with an embedded profile is written out to a sidecar file.
  const iccBytes = (await sharp(source).metadata()).icc;
  const iccPath = iccBytes ? `${master}.icc` : null;
  if (iccPath && iccBytes) await writeFile(iccPath, iccBytes);

  if (plan.kind === "keep") {
    // Source is already dense enough — no need to invent anything. Still
    // route through sharp once to apply EXIF rotation, so every downstream
    // stage can treat the master's dimensions as the truth without
    // re-checking orientation.
    await sharp(source)
      .autoOrient()
      .withMetadata()
      .png({ compressionLevel: 6 })
      .toFile(master);
  } else if (options.photo) {
    const { target } = plan;
    await enlargePhoto({ source, master, size: { width, height }, target, mode: options.photo, iccPath });
    if (iccPath) await rm(iccPath, { force: true });
    console.log(
      `upscale: ${label} photo ${width}x${height} -> ${target.width}x${target.height} (${options.photo}) in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  } else {
    const { width: targetWidth, height: targetHeight } = plan.target;
    const { width: modelWidth, height: modelHeight } = plan.modelInput;

    // Orient first: the AI model must see the image the way it will actually
    // display, not however EXIF says to rotate it later. The shrink to the
    // size the plan chose happens in the same pass.
    const orientedPath = `${master}.oriented.png`;
    let oriented = sharp(source).autoOrient();
    if (modelWidth < width && modelHeight < height) {
      oriented = oriented.resize(modelWidth, modelHeight, {
        kernel: "lanczos3",
        fit: "fill",
      });
    }
    // Barely compressed, like the model's own output below: both are read
    // once and deleted. sharp applies the blur after the resize whatever
    // order they are chained in, which is the order wanted.
    await oriented
      .blur(MODEL_INPUT_BLUR)
      .png({ compressionLevel: 1 })
      .toFile(orientedPath);

    // The model is fixed at 4x. Run it once, then Lanczos to exactly the
    // size this job needs: DOWN by at most a few rounding pixels when its
    // input was a quarter of the target, or UP when the input was smaller —
    // an oversized source shrunk to its true size, or a target over 4x (the
    // AI pass supplies real detail for the first 4x, and Lanczos stretches
    // the remainder rather than running the model twice — a second AI pass
    // would compound its own artifacts on invented pixels, which is worse
    // than an honest, smooth stretch on top of real detail).
    const aiPath = `${master}.ai4x.png`;
    const ai = await aiUpscale4x(orientedPath, aiPath);

    let finalPipeline = sharp(aiPath);
    if (ai.width !== targetWidth || ai.height !== targetHeight) {
      finalPipeline = finalPipeline.resize(targetWidth, targetHeight, {
        kernel: "lanczos3",
        fit: "fill",
      });
    }

    if (iccPath) finalPipeline = finalPipeline.withIccProfile(iccPath);

    await finalPipeline
      .withMetadata()
      .png({ compressionLevel: 6 })
      .toFile(master);

    await Promise.all([
      rm(orientedPath, { force: true }),
      rm(aiPath, { force: true }),
      iccPath ? rm(iccPath, { force: true }) : Promise.resolve(),
    ]);

    console.log(
      `upscale: ${label} ${width}x${height}${
        oversize > 1 ? ` (${oversize}x oversized)` : ""
      } -> model ${modelWidth}x${modelHeight} -> ${targetWidth}x${targetHeight} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  }

  return { upscaled: plan.kind === "model", oversize };
}

/**
 * Produce `master.png`, resampling upward only when the source is short of the
 * largest size's requirement.
 *
 * PNG, not JPEG: this is an intermediate that every crop is cut from, and
 * re-encoding lossy at each stage would compound artifacts. Disk is free here.
 *
 * Idempotent — an existing master is left alone, so re-running a batch does
 * not redo the expensive resample.
 */
export async function upscale(job: PosterJob): Promise<ProbeResult> {
  if (!job.probe) {
    throw new Error("upscale requires a completed probe");
  }

  const source = jobAsset(job.batchId, job.id, job.sourceRelPath);
  const master = jobAsset(job.batchId, job.id, MASTER_FILE);

  try {
    await access(master);
    // Already built. Re-read its real dimensions rather than trusting the
    // recorded ones, in case it was replaced by hand.
    const metadata = await sharp(master).metadata();
    if (metadata.width && metadata.height) {
      const size = { width: metadata.width, height: metadata.height };
      return {
        ...job.probe,
        ...size,
        dpiBySize: dpiBySize(size, job.kind),
        coverage: coverageFor(size, job.kind),
      };
    }
  } catch {
    // Not built yet — the normal path.
  }

  const { width, height } = job.probe;

  // The weakest size decides. Split posters measure per-panel, which
  // dpiBySize already accounts for.
  const worstDpi = Math.min(
    ...sizeIdsFor(job.kind).map((id) => job.probe!.dpiBySize[id]),
  );
  const { upscaled, oversize } = await buildMaster({
    source,
    master,
    width,
    height,
    worstDpi,
    label: job.sourceName,
  });

  const metadata = await sharp(master).metadata();
  const size = {
    width: metadata.width ?? width,
    height: metadata.height ?? height,
  };

  return {
    ...job.probe,
    ...size,
    upscaled,
    dpiBySize: dpiBySize(size, job.kind),
    sourceDpiBySize: dpiBySize(
      { width: width / oversize, height: height / oversize },
      job.kind,
    ),
    // Recomputed rather than carried over: a resample can change the aspect
    // ratio slightly through rounding, and coverage is derived from it.
    coverage: coverageFor(size, job.kind),
  };
}
