/**
 * The bordered photo prints: Retro Prints (two sizes) and Mini Pocket Prints.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * MIRRORED CONSTANTS — see `scripts/check-drift.mjs`
 *
 * The paper sizes and the border insets below are copies of `RETRO_BORDER`,
 * `MINI_POCKET_WIDTH_MM` and the `photoPrint` entries in
 * litwalls/src/lib/custom-products.ts. The storefront's crop editor frames the
 * customer's photo to the WINDOW these numbers leave inside the border, so a
 * different border here would print a photo cropped to a shape it was never
 * framed for. The text is kept in the storefront's own shape on purpose so the
 * drift check can read both files with one pattern.
 * ─────────────────────────────────────────────────────────────────────────
 */

/** Border insets as fractions of the paper width, as the storefront draws them. */
const RETRO_BORDER = { side: 0.0435, top: 0.045, bottom: 0.242 };
const MINI_POCKET_WIDTH_MM = 63.5;

export type PhotoFormatId = "retro-35x42" | "retro-a6" | "mini";

export type PhotoFormat = {
  id: PhotoFormatId;
  /** For the screen: "Retro 3.5″ × 4.2″". */
  label: string;
  /** For file and folder names, which cannot hold quotes: "Retro 3.5x4.2". */
  fileLabel: string;
  widthMm: number;
  heightMm: number;
  border: { side: number; top: number; bottom: number };
};

export const PHOTO_FORMATS: Record<PhotoFormatId, PhotoFormat> = {
  "retro-35x42": {
    id: "retro-35x42",
    label: "Retro 3.5″ × 4.2″",
    fileLabel: "Retro 3.5x4.2",
    widthMm: 88.9,
    heightMm: 106.68,
    border: RETRO_BORDER,
  },
  "retro-a6": {
    id: "retro-a6",
    label: "Retro A6",
    fileLabel: "Retro A6",
    widthMm: 105,
    heightMm: 148,
    border: RETRO_BORDER,
  },
  mini: {
    id: "mini",
    label: "Mini Pocket 2.5″ × 3.5″",
    fileLabel: "Mini Pocket 2.5x3.5",
    widthMm: MINI_POCKET_WIDTH_MM,
    heightMm: 88.9,
    border: {
      side: 3 / MINI_POCKET_WIDTH_MM,
      top: 3 / MINI_POCKET_WIDTH_MM,
      bottom: 14 / MINI_POCKET_WIDTH_MM,
    },
  },
};

export const PHOTO_FORMAT_IDS = Object.keys(PHOTO_FORMATS) as PhotoFormatId[];

/** Prints and sheets are made at this density. */
export const PRINT_DPI = 300;

/** The paper the sheets are printed on, in inches. */
export const SHEET_INCHES = { width: 11.5, height: 17.5 } as const;

export const SHEET_PIXELS = {
  width: Math.round(SHEET_INCHES.width * PRINT_DPI),
  height: Math.round(SHEET_INCHES.height * PRINT_DPI),
} as const;

export function isPhotoFormatId(value: string): value is PhotoFormatId {
  return value in PHOTO_FORMATS;
}

const MINI_HANDLE = "mini-pocket-prints-pack-of-5";
const RETRO_HANDLE = "retro-prints";

/**
 * Which format a photo-set line is, from its product and the Size the customer
 * picked. Null for anything unrecognised, so an unexpected variant fails with a
 * reason instead of being printed at a guessed size.
 *
 * The Mini product has no Size option: its one size is fixed.
 */
export function photoFormatFor(
  handle: string,
  sizeLabel: string | null | undefined,
): PhotoFormatId | null {
  if (handle === MINI_HANDLE) return "mini";
  if (handle !== RETRO_HANDLE) return null;

  const size = (sizeLabel ?? "").trim();
  // Shopify's value is `3.5" × 4.2"`; tolerate the ″ and x spellings of it.
  if (/^3\.5\D+4\.2\D*$/.test(size)) return "retro-35x42";
  if (/^A6$/i.test(size)) return "retro-a6";
  return null;
}

/** "Set of 10" → 10. Null when the option is not in that form. */
export function setSize(quantityLabel: string | null | undefined): number | null {
  const match = (quantityLabel ?? "").match(/^Set of (\d+)$/i);
  return match ? Number(match[1]) : null;
}

export type PrintLayout = {
  /** The whole paper print, border included. */
  paper: { width: number; height: number };
  /** Where the photo sits inside it. */
  window: { x: number; y: number; width: number; height: number };
  /** The window's real size in millimetres, which is what the photo is judged against. */
  windowMm: { width: number; height: number };
};

/**
 * The paper and the photo window in pixels at print density.
 *
 * Mirrors the storefront's `PhotoPrintPaper`: every border fraction is a
 * fraction of the paper WIDTH, including the top and bottom ones. The window is
 * therefore W × (1 − 2·side) wide and H − W × (top + bottom) tall — a near
 * square for the 3.5″ × 4.2″ retro print, but not for A6.
 */
export function printLayout(format: PhotoFormat): PrintLayout {
  const px = (mm: number) => Math.round((mm / 25.4) * PRINT_DPI);
  const paper = { width: px(format.widthMm), height: px(format.heightMm) };

  const side = Math.round(format.border.side * paper.width);
  const top = Math.round(format.border.top * paper.width);
  const bottom = Math.round(format.border.bottom * paper.width);

  return {
    paper,
    window: {
      x: side,
      y: top,
      width: paper.width - 2 * side,
      height: paper.height - top - bottom,
    },
    windowMm: {
      width: format.widthMm * (1 - 2 * format.border.side),
      height: format.heightMm - format.widthMm * (format.border.top + format.border.bottom),
    },
  };
}
