import "server-only";

import sharp from "sharp";

import { PRINT_JPEG } from "@/lib/image/print-output";
import { PRINT_DPI, SHEET_PIXELS } from "@/lib/orders/photo-formats";
import {
  cutMarks,
  labelDots,
  labelRect,
  labelText,
  sheetGrid,
  type Rect,
} from "@/lib/orders/sheet-layout";
import type { PhotoFormatId } from "@/lib/orders/photo-formats";

/**
 * Draws one sheet: white paper, cut marks, order numbers, then the prints.
 *
 * The marks and numbers are laid down first and the prints go on top, so
 * nothing can ever show inside a print — a mark that has to cross a place where
 * prints touch is simply covered there and seen only in the gutters and margins
 * either side. The numbers are drawn as little squares rather than as text, so
 * they come out the same on any machine whatever fonts it has.
 */

const MARK_COLOUR = "#6b6b6b";
const LABEL_COLOUR = "#000000";

export type SheetPrint = {
  /** The print's PNG at its true pixel size. */
  file: string;
  /** "#1012": printed beside it. */
  orderName: string;
};

function rectsToPath(rects: Rect[]): string {
  return rects
    .map((rect) => `M${rect.x} ${rect.y}h${rect.width}v${rect.height}h${-rect.width}z`)
    .join("");
}

/** The marks and numbers as one transparent SVG the size of the sheet. */
export function sheetOverlay(formatId: PhotoFormatId, orderNames: string[]): string {
  const grid = sheetGrid(formatId);
  const marks = cutMarks(grid, orderNames.length);

  const dots: Rect[] = [];
  orderNames.forEach((name, index) => {
    const cell = grid.cells[index];
    if (!cell) return;
    const text = labelText(name);
    if (!text) return;
    dots.push(...labelDots(text, labelRect(cell, text)));
  });

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SHEET_PIXELS.width}" height="${SHEET_PIXELS.height}" ` +
    `viewBox="0 0 ${SHEET_PIXELS.width} ${SHEET_PIXELS.height}" shape-rendering="crispEdges">` +
    `<path fill="${MARK_COLOUR}" d="${rectsToPath(marks)}"/>` +
    `<path fill="${LABEL_COLOUR}" d="${rectsToPath(dots)}"/>` +
    `</svg>`
  );
}

/** Write the sheet as a 300 dpi JPEG. `prints` fill the grid in reading order. */
export async function renderSheet(options: {
  formatId: PhotoFormatId;
  prints: SheetPrint[];
  outPath: string;
}): Promise<void> {
  const { formatId, prints, outPath } = options;
  const grid = sheetGrid(formatId);

  if (prints.length === 0) throw new Error("A sheet needs at least one print.");
  if (prints.length > grid.capacity) {
    throw new Error(`${prints.length} prints do not fit on one sheet (it holds ${grid.capacity}).`);
  }

  const overlay = Buffer.from(
    sheetOverlay(
      formatId,
      prints.map((print) => print.orderName),
    ),
  );

  await sharp({
    create: {
      width: SHEET_PIXELS.width,
      height: SHEET_PIXELS.height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite([
      { input: overlay, left: 0, top: 0 },
      ...(await Promise.all(
        prints.map(async (print, index) => ({
          // Turned a quarter turn when the layout fits more that way.
          input: grid.rotated
            ? await sharp(print.file).rotate(90).png({ compressionLevel: 1 }).toBuffer()
            : print.file,
          left: grid.cells[index].x,
          top: grid.cells[index].y,
        })),
      )),
    ])
    .withMetadata({ density: PRINT_DPI })
    .jpeg(PRINT_JPEG)
    .toFile(outPath);
}
