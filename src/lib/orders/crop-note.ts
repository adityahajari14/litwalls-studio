import type { NormRect } from "@/lib/print/types";

/**
 * The "Crop" note on an order line, turned back into a crop.
 *
 * The storefront normally bakes the customer's crop into the file it uploads.
 * When it cannot (a browser that fails to render a big canvas), it uploads the
 * original and writes the crop as a sentence — see `describeEdit` in
 * litwalls/src/lib/artwork-edit.ts:
 *
 *   rotate 90° clockwise, then crop from left 12.5%, top 3%, width 80%, height 60%
 *
 * MIRRORED FORMAT: if that sentence changes there, this has to change here.
 * The percentages are fractions of the image AFTER the rotation, and the
 * image as it displays (EXIF orientation applied), which is how the browser
 * decoded it when the customer framed it.
 */

export type CropNote = {
  rotation: 0 | 90 | 180 | 270;
  /** Normalised against the rotated image. */
  rect: NormRect;
};

const NOTE =
  /^(?:rotate (90|180|270)° clockwise, then )?crop from left ([\d.]+)%, top ([\d.]+)%, width ([\d.]+)%, height ([\d.]+)%$/;

/** Null when the text is not a crop sentence, or describes an empty or off-image area. */
export function parseCropNote(text: string | undefined | null): CropNote | null {
  const match = text?.trim().match(NOTE);
  if (!match) return null;

  const [left, top, width, height] = match.slice(2).map((value) => Number(value) / 100);
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;

  // A hair of tolerance: the storefront rounds to three decimals of a percent.
  const slack = 0.0005;
  if (left < 0 || top < 0 || left + width > 1 + slack || top + height > 1 + slack) {
    return null;
  }

  return {
    rotation: (match[1] ? Number(match[1]) : 0) as CropNote["rotation"],
    rect: {
      x: left,
      y: top,
      width: Math.min(width, 1 - left),
      height: Math.min(height, 1 - top),
    },
  };
}

/** The crop in whole pixels of an image `size` wide and high, always inside it. */
export function cropPixels(
  rect: NormRect,
  size: { width: number; height: number },
): { left: number; top: number; width: number; height: number } {
  const left = Math.min(size.width - 1, Math.max(0, Math.round(rect.x * size.width)));
  const top = Math.min(size.height - 1, Math.max(0, Math.round(rect.y * size.height)));
  return {
    left,
    top,
    width: Math.max(1, Math.min(size.width - left, Math.round(rect.width * size.width))),
    height: Math.max(1, Math.min(size.height - top, Math.round(rect.height * size.height))),
  };
}

/**
 * The biggest centred area of `size` with the given shape, in whole pixels.
 *
 * Used to trim a photo to the print's exact proportions. The storefront
 * already crops to that shape, so this normally removes nothing; it is the
 * guard for a file that arrives a few pixels off.
 */
export function centredCover(
  size: { width: number; height: number },
  aspect: number,
): { left: number; top: number; width: number; height: number } {
  let width = size.width;
  let height = Math.round(width / aspect);

  if (height > size.height) {
    height = size.height;
    width = Math.round(height * aspect);
  }

  width = Math.max(1, Math.min(size.width, width));
  height = Math.max(1, Math.min(size.height, height));

  return {
    left: Math.floor((size.width - width) / 2),
    top: Math.floor((size.height - height) / 2),
    width,
    height,
  };
}
