import "server-only";

import { copyFile } from "node:fs/promises";
import { dirname } from "node:path";
import sharp from "sharp";

import { PIECES, type PosterPieceId } from "@/lib/orders/pieces";
import { poolAbsolutePath, thumbPath } from "@/lib/orders/pool-store";
import { ensureDir } from "@/lib/pipeline/paths";
import { targetPixels } from "@/lib/print/sizes";
import type { SizeId } from "@/lib/print/types";

/**
 * Putting a finished print file into the pool, checked against the size it is
 * going to be printed at.
 */

/** How far a file's shape may be off before trimming it would cut real artwork. */
const TRIM_LIMIT = 0.03;
/** Below this, the difference is rounding. */
const SAME_SHAPE = 0.002;

/**
 * Copy a poster file into the pool, exactly the pixels its size prints at.
 *
 * Files Studio makes now are already right and are copied as they are. An older
 * catalogue file may be a slightly different shape; its edges are trimmed and a
 * warning says so. Anything further off is refused: a stretched poster is worse
 * than a stopped one.
 */
export async function poolPoster(
  source: string,
  relative: string,
  piece: PosterPieceId,
): Promise<{ warnings: string[] }> {
  const sizeId = piece.replace(/-panel$/, "") as SizeId;
  const target = poolAbsolutePath(relative);
  await ensureDir(dirname(target));

  const meta = await sharp(source).metadata();
  const turned = (meta.orientation ?? 1) >= 5;
  const width = (turned ? meta.height : meta.width) ?? 0;
  const height = (turned ? meta.width : meta.height) ?? 0;
  if (!width || !height) throw new Error("The print file is not a readable image.");

  const want = targetPixels(sizeId, width > height ? "landscape" : "portrait");
  const warnings: string[] = [];

  if (width === want.width && height === want.height && !turned) {
    await copyFile(source, target);
  } else {
    const off = Math.abs(width / height / (want.width / want.height) - 1);
    const { label } = PIECES[piece];
    if (off > TRIM_LIMIT) {
      throw new Error(
        `The print file is ${width} × ${height} pixels, which is not the shape of ${label}. Make its print files again.`,
      );
    }
    if (off > SAME_SHAPE) {
      warnings.push(`The print file is ${(off * 100).toFixed(1)}% off the shape of ${label}, so its edges were trimmed.`);
    }
    if (Math.max(width, height) < Math.max(want.width, want.height) * 0.9) {
      warnings.push(`The print file is only ${width} × ${height} pixels, smaller than ${label} needs. It may print soft.`);
    }
    await sharp(source)
      .autoOrient()
      .resize(want.width, want.height, { fit: "cover", kernel: "lanczos3" })
      .keepIccProfile()
      .png({ compressionLevel: 3 })
      .toFile(target);
  }

  await writeThumb(relative);
  return { warnings };
}

/** The small copy the screen's previews use. */
export async function writeThumb(relative: string): Promise<string> {
  const path = thumbPath(relative);
  await sharp(poolAbsolutePath(relative))
    .resize(700, 700, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 82 })
    .toFile(path);
  return path;
}
