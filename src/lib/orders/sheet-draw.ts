import "server-only";

import sharp from "sharp";

import { PRINT_JPEG } from "@/lib/image/print-output";
import { PRINT_DPI } from "@/lib/orders/photo-formats";
import { PAPERS, PIECES } from "@/lib/orders/pieces";
import {
  cutMarks,
  labelDots,
  labelRect,
  labelText,
  MARK_THICKNESS,
  sheetPieces,
  type Rect,
  type Sheet,
} from "@/lib/orders/sheet-layout";

/**
 * Draws one sheet: white paper, cut marks, order numbers, then the prints.
 *
 * The marks and numbers are laid down first and the pieces go on top, border
 * and all, so nothing can ever show inside a piece. The numbers are drawn as
 * little squares rather than as text, so they come out the same on any machine
 * whatever fonts it has.
 *
 * Every print is converted to sRGB on the way: a poster can carry its own
 * colour profile, and pasting its raw numbers onto a shared sheet would shift
 * its colours.
 */

/** Raise this when sheets are drawn differently, so no browser keeps showing an old preview. */
export const SHEET_LOOK = 4;

const MARK_COLOUR = "#6b6b6b";
const LABEL_COLOUR = "#000000";
const WHITE = { r: 255, g: 255, b: 255 };

/**
 * The same quality as every other print file, without mozjpeg: on a whole sheet
 * it takes ten times as long (3.5 s against 0.3) to save 4% of the file.
 */
const SHEET_JPEG = { ...PRINT_JPEG, mozjpeg: false };

export type SheetPrint = {
  /** What is printed beside the piece: "#1012", or "#1012 2/3" for a split panel. */
  label: string;
};

/**
 * A rectangle on a picture `scale` times the size. Its edges are rounded, not
 * its size, so a line and the piece it runs along still meet exactly.
 */
function scaled(rect: Rect, scale: number): Rect {
  const x = Math.round(rect.x * scale);
  const y = Math.round(rect.y * scale);
  return {
    x,
    y,
    width: Math.max(1, Math.round((rect.x + rect.width) * scale) - x),
    height: Math.max(1, Math.round((rect.y + rect.height) * scale) - y),
  };
}

function rectsToPath(rects: Rect[]): string {
  return rects
    .map((rect) => `M${rect.x} ${rect.y}h${rect.width}v${rect.height}h${-rect.width}z`)
    .join("");
}

/**
 * The marks and numbers as one transparent SVG, `scale` times the size of the
 * sheet. A mark is always at least one whole dot thick: on a small picture it
 * would otherwise fade away, or fall under the piece beside it.
 */
export function sheetOverlay<T extends SheetPrint>(sheet: Sheet<T>, scale = 1): string {
  const { width, height } = PAPERS[sheet.paper].pixels;

  const dots = sheetPieces(sheet).flatMap(({ entry, piece, cell }) => {
    const text = labelText(entry.label);
    if (!text || PIECES[piece].fullSheet) return [];
    return labelDots(sheet.paper, text, labelRect(sheet.paper, cell, text));
  });

  const thickness = Math.max(MARK_THICKNESS, Math.ceil(1 / scale));
  const marks = cutMarks(sheet, thickness).map((mark) => scaled(mark, scale));

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(width * scale)}" height="${Math.round(height * scale)}">` +
    `<path fill="${MARK_COLOUR}" shape-rendering="crispEdges" d="${rectsToPath(marks)}"/>` +
    `<path fill="${LABEL_COLOUR}" transform="scale(${scale})"${scale === 1 ? ` shape-rendering="crispEdges"` : ""} d="${rectsToPath(dots)}"/>` +
    `</svg>`
  );
}

/** An image turned to lie the way `box` does, in sRGB, exactly `box` in size. */
async function fitted(file: string, box: { width: number; height: number }) {
  const meta = await sharp(file).metadata();
  const wide = (meta.width ?? 0) > (meta.height ?? 0);
  const turn = wide !== box.width > box.height;

  // The turn is a step of its own: sharp would otherwise resize before it.
  const source = turn ? await sharp(file).rotate(90).png({ compressionLevel: 0 }).toBuffer() : file;
  const image = sharp(source);
  const size = turn
    ? { width: meta.height, height: meta.width }
    : { width: meta.width, height: meta.height };
  if (size.width !== box.width || size.height !== box.height) {
    image.resize(box.width, box.height, { kernel: "lanczos3", fit: "fill" });
  }
  const { data, info } = await image
    .flatten({ background: WHITE })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, raw: { width: info.width, height: info.height, channels: info.channels } };
}

/**
 * The sheet as a JPEG. `fileOf` gives each piece's image; `scale` draws a small
 * version for the screen, from the very same layout.
 */
export async function drawSheet<T extends SheetPrint>(
  sheet: Sheet<T>,
  fileOf: (entry: T) => string,
  scale = 1,
): Promise<Buffer> {
  const { width, height } = PAPERS[sheet.paper].pixels;
  const pieces = sheetPieces(sheet);
  if (pieces.length === 0) throw new Error("A sheet needs at least one print.");

  // A 13 × 19 poster is the whole file. It keeps its own pixels and real
  // density rather than being stretched to 300 dpi for nothing.
  if (scale === 1 && PIECES[pieces[0].piece].fullSheet) {
    const file = fileOf(pieces[0].entry);
    const meta = await sharp(file).metadata();
    const short = Math.min(meta.width!, meta.height!);
    const long = Math.max(meta.width!, meta.height!);
    const { data, raw } = await fitted(file, { width: short, height: long });
    return sharp(data, { raw })
      .withMetadata({ density: Math.round(short / (width / PRINT_DPI)) })
      .jpeg(SHEET_JPEG)
      .toBuffer();
  }

  const at = (value: number) => Math.round(value * scale);
  const layers = await Promise.all(
    pieces.map(async ({ entry, piece, cell, art }) => {
      const spot = scaled(art, scale);
      const image = await fitted(fileOf(entry), { width: spot.width, height: spot.height });
      const placed = { input: image.data, raw: image.raw, left: spot.x, top: spot.y };
      if (PIECES[piece].border === 0) return [placed];
      // The white border is laid down too, so no mark can show in it.
      const whole = scaled(cell, scale);
      const border = {
        input: { create: { width: whole.width, height: whole.height, channels: 3 as const, background: WHITE } },
        left: whole.x,
        top: whole.y,
      };
      return [border, placed];
    }),
  );

  return sharp({
    create: { width: at(width), height: at(height), channels: 3, background: WHITE },
  })
    .composite([{ input: Buffer.from(sheetOverlay(sheet, scale)), left: 0, top: 0 }, ...layers.flat()])
    .withMetadata({ density: Math.round(PRINT_DPI * scale) })
    .jpeg(scale === 1 ? SHEET_JPEG : { quality: 80 })
    .toBuffer();
}
