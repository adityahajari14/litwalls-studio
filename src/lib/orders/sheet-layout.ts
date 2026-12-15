import {
  PHOTO_FORMATS,
  PRINT_DPI,
  printLayout,
  SHEET_PIXELS,
  type PhotoFormatId,
} from "@/lib/orders/photo-formats";

/**
 * Where bordered prints go on an 11.5″ × 17.5″ sheet, which prints go on which
 * sheet, and the marks that go with them. Pure — no images, no disk — so the
 * arithmetic is tested directly.
 *
 * The layout rules, all of them about being able to cut the sheet apart:
 *
 *  - Prints are true size, in a grid, all the same way round. One print type to
 *    a sheet. A print is turned a quarter turn only when that fits more of
 *    them (Mini Pocket does).
 *  - Nothing — print, mark or order number — goes closer to the paper's edge than
 *    the safe margin, because a printer cannot print right to the edge. The
 *    margin is 0.2 in unless `ORDERS_SHEET_MARGIN_IN` says otherwise.
 *  - Where the paper has room the columns are separated by gutters, wide enough
 *    for the order number that sits against the left edge of each print.
 *  - Where it has none (a Mini Pocket sheet fills all 17.5″, an A6 sheet all
 *    but 0.02″), the rows touch and the cut is marked in the side margins and
 *    gutters instead.
 *  - Nothing is ever drawn inside a print. Marks are laid down first and the
 *    prints go on top.
 */

const SHEET = SHEET_PIXELS;

/** How close to the paper's edge anything may go, unless the environment says otherwise. */
export const DEFAULT_SAFE_MARGIN_IN = 0.2;

/** The safe margin in pixels: 0.2 in, or `ORDERS_SHEET_MARGIN_IN` when that is a sensible number. */
export function safeMarginPixels(): number {
  const wanted = Number(process.env.ORDERS_SHEET_MARGIN_IN);
  const inches =
    process.env.ORDERS_SHEET_MARGIN_IN?.trim() && Number.isFinite(wanted) && wanted >= 0 && wanted <= 1
      ? wanted
      : DEFAULT_SAFE_MARGIN_IN;
  return Math.round(inches * PRINT_DPI);
}

/** Wider than this and a gutter is just waste; the spare paper goes to the margins. */
const MAX_GUTTER_X = 120; // 0.4″
const MAX_GUTTER_Y = 75; // 0.25″
/** A row gap smaller than this is not worth having: the rows touch instead. */
const MIN_GUTTER_Y = 30; // 0.1″

/** How far a cut mark reaches past the outermost prints, where the paper allows. */
export const MARK_REACH = 60; // 0.2″
/** Thickness of a cut mark, in pixels (about 0.17 mm). */
export const MARK_THICKNESS = 2;

/** The order number's dot size, and the clear space between it and its print. */
export const LABEL_SCALE = 4;
export const LABEL_CLEARANCE = 6;

export type Rect = { x: number; y: number; width: number; height: number };

export type Grid = {
  formatId: PhotoFormatId;
  cols: number;
  rows: number;
  /** Prints that fit on one sheet. */
  capacity: number;
  /** The print as made, upright. */
  print: { width: number; height: number };
  /** True when each print is turned a quarter turn on the sheet. */
  rotated: boolean;
  /** The safe margin the layout keeps clear all round, in pixels. */
  margin: number;
  gapX: number;
  gapY: number;
  /** Every cell in reading order: left to right, then down. Rotated cells are already turned. */
  cells: Rect[];
};

export function sheetGrid(formatId: PhotoFormatId, margin = safeMarginPixels()): Grid {
  const print = printLayout(PHOTO_FORMATS[formatId]).paper;

  // Upright, or turned a quarter turn if that fits more. Upright wins a tie.
  const upright = arrange(formatId, print, false, margin);
  const turned = arrange(formatId, { width: print.height, height: print.width }, true, margin);
  const best = turned.capacity > upright.capacity ? turned : upright;
  return { ...best, print };
}

function arrange(
  formatId: PhotoFormatId,
  cell: { width: number; height: number },
  rotated: boolean,
  margin: number,
): Omit<Grid, "print"> {
  // Only the area inside the safe margin can be used.
  const usable = { width: SHEET.width - 2 * margin, height: SHEET.height - 2 * margin };

  const cols = Math.max(0, Math.floor(usable.width / cell.width));
  const rows = Math.max(0, Math.floor(usable.height / cell.height));

  const spareX = usable.width - cols * cell.width;
  const gapX = Math.min(Math.floor(spareX / (cols + 1)), MAX_GUTTER_X);
  const originX = margin + Math.floor((spareX - (cols - 1) * gapX) / 2);

  const spareY = usable.height - rows * cell.height;
  const evenGap = Math.floor(spareY / (rows + 1));
  const gapY = evenGap >= MIN_GUTTER_Y ? Math.min(evenGap, MAX_GUTTER_Y) : 0;
  const originY = margin + Math.floor((spareY - (rows - 1) * gapY) / 2);

  const cells: Rect[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      cells.push({
        x: originX + col * (cell.width + gapX),
        y: originY + row * (cell.height + gapY),
        width: cell.width,
        height: cell.height,
      });
    }
  }

  return { formatId, cols, rows, capacity: cols * rows, rotated, margin, gapX, gapY, cells };
}

/* ---------------------------------------------------------------- order numbers */

/** A 5 × 7 dot font: just the characters an order number is made of. */
const GLYPHS: Record<string, string[]> = {
  "#": [".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."],
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "#....", "####.", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "....#", ".###."],
};

const GLYPH_COLS = 5;
const GLYPH_ROWS = 7;

/** The characters the dot font can draw; anything else is dropped from a label. */
export function labelText(orderName: string): string {
  return [...orderName].filter((char) => char in GLYPHS).join("");
}

/** The box a label takes up when it runs upward along an edge. */
export function labelBox(text: string, scale = LABEL_SCALE): { width: number; height: number } {
  const length = text.length === 0 ? 0 : (text.length * (GLYPH_COLS + 1) - 1) * scale;
  return { width: GLYPH_ROWS * scale, height: length };
}

/**
 * Where an order number goes: against the left edge of its print, in the
 * gutter or margin, running upward and centred on the print's height.
 */
export function labelRect(cell: Rect, text: string, scale = LABEL_SCALE): Rect {
  const box = labelBox(text, scale);
  return {
    x: cell.x - LABEL_CLEARANCE - box.width,
    y: cell.y + Math.floor((cell.height - box.height) / 2),
    width: box.width,
    height: box.height,
  };
}

/** The dots of a label, as small squares, reading from bottom to top inside `rect`. */
export function labelDots(text: string, rect: Rect, scale = LABEL_SCALE): Rect[] {
  const dots: Rect[] = [];
  const bottom = rect.y + rect.height;

  [...text].forEach((char, index) => {
    const glyph = GLYPHS[char];
    if (!glyph) return;
    glyph.forEach((line, row) => {
      [...line].forEach((mark, column) => {
        if (mark !== "#") return;
        const along = index * (GLYPH_COLS + 1) + column;
        dots.push({
          x: rect.x + row * scale,
          y: bottom - (along + 1) * scale,
          width: scale,
          height: scale,
        });
      });
    });
  });

  return dots;
}

/* -------------------------------------------------------------------- cut marks */

/**
 * The cut marks for a sheet holding `count` prints, as thin rectangles.
 *
 * They run along every print edge and out past the outermost prints, so they
 * show in the margins and gutters. Where prints touch, the line sits on the
 * shared boundary — which the prints, laid on top afterwards, hide — and shows
 * only where it crosses a gutter or margin, marking the cut from both sides.
 */
export function cutMarks(grid: Grid, count: number): Rect[] {
  const used = grid.cells.slice(0, Math.min(count, grid.capacity));
  if (used.length === 0) return [];

  const t = MARK_THICKNESS;
  const left = Math.min(...used.map((cell) => cell.x));
  const right = Math.max(...used.map((cell) => cell.x + cell.width));
  const top = Math.min(...used.map((cell) => cell.y));
  const bottom = Math.max(...used.map((cell) => cell.y + cell.height));

  // Marks reach out into the gutters and margins, but never into the unprintable edge.
  const x1 = Math.max(grid.margin, left - MARK_REACH);
  const x2 = Math.min(SHEET.width - grid.margin, right + MARK_REACH);
  const y1 = Math.max(grid.margin, top - MARK_REACH);
  const y2 = Math.min(SHEET.height - grid.margin, bottom + MARK_REACH);

  const marks = new Map<string, Rect>();
  const add = (rect: Rect) => marks.set(`${rect.x},${rect.y},${rect.width},${rect.height}`, rect);

  for (const cell of used) {
    // Vertical lines: just outside each side, or on the boundary when touching.
    const xs =
      grid.gapX > 0
        ? [cell.x - t, cell.x + cell.width]
        : [cell.x - 1, cell.x + cell.width - 1];
    for (const x of xs) add({ x, y: y1, width: t, height: y2 - y1 });

    const ys =
      grid.gapY > 0
        ? [cell.y - t, cell.y + cell.height]
        : [cell.y - 1, cell.y + cell.height - 1];
    for (const y of ys) add({ x: x1, y, width: x2 - x1, height: t });
  }

  return [...marks.values()];
}

/* ----------------------------------------------------------- which print, where */

export type PoolCell = {
  orderId: string;
  /** "#1012". */
  orderName: string;
  /** Position in the order queue: older orders have smaller numbers. */
  orderRank: number;
  /** Which photo of the order's lines, so one order's prints stay in order. */
  photo: number;
  /** The pooled print this cell is a copy of, e.g. "<orderId>:<line>:<photo>". */
  printKey: string;
};

/**
 * Deal the waiting prints out to sheets.
 *
 * An order's prints stay together on one sheet wherever they fit. A sheet is
 * only added when nothing already has room — and if keeping orders whole would
 * cost an extra sheet, the least-filled sheet is emptied into the gaps of the
 * others instead, splitting an order across two sheets. The sheet count is
 * therefore always the minimum, `ceil(prints / capacity)`.
 *
 * Within a sheet, prints run in order of age, an order's own prints side by
 * side, so a row of the sheet reads as a run of orders.
 */
export function assignSheets(cells: PoolCell[], capacity: number): PoolCell[][] {
  if (cells.length === 0) return [];

  const byOrder = new Map<string, PoolCell[]>();
  for (const cell of [...cells].sort(compareCells)) {
    const group = byOrder.get(cell.orderId) ?? [];
    group.push(cell);
    byOrder.set(cell.orderId, group);
  }

  const sheets: PoolCell[][] = [];

  for (const group of byOrder.values()) {
    // An order bigger than a sheet fills whole sheets first; what is left over
    // is then placed like any other order.
    let rest = group;
    while (rest.length > capacity) {
      sheets.push(rest.slice(0, capacity));
      rest = rest.slice(capacity);
    }

    const room = sheets.find((sheet) => capacity - sheet.length >= rest.length);
    if (room) room.push(...rest);
    else sheets.push([...rest]);
  }

  const needed = Math.ceil(cells.length / capacity);
  while (sheets.length > needed) {
    sheets.sort((a, b) => a.length - b.length);
    const emptied = sheets.shift()!;
    for (const cell of emptied) {
      const target = sheets.find((sheet) => sheet.length < capacity)!;
      target.push(cell);
    }
  }

  return sheets.map((sheet) => sheet.sort(compareCells));
}

function compareCells(a: PoolCell, b: PoolCell): number {
  return (
    a.orderRank - b.orderRank ||
    a.photo - b.photo ||
    a.printKey.localeCompare(b.printKey)
  );
}

/**
 * The sheet's packing list, as plain text: the print type, how many, and for
 * each row of the sheet which orders' prints sit in it. Order numbers only —
 * nothing about the customer.
 */
export function packingList(options: {
  sheetNumber: number;
  formatId: PhotoFormatId;
  cells: Pick<PoolCell, "orderName">[];
  made: Date;
}): string {
  const { sheetNumber, formatId, cells, made } = options;
  const grid = sheetGrid(formatId);
  const label = PHOTO_FORMATS[formatId].label;
  const pad = String(sheetNumber).padStart(4, "0");

  const lines = [
    `Sheet ${pad} - ${label}`,
    `${cells.length} of ${grid.capacity} prints on an 11.5 x 17.5 inch sheet - made ${made
      .toISOString()
      .slice(0, 10)}`,
    `Everything is kept ${(grid.margin / PRINT_DPI).toFixed(2)} in clear of the paper edge.`,
    "",
    "Each order number is printed to the left of its print. Cut along the marks.",
    "",
  ];

  for (let row = 0; row < grid.rows; row += 1) {
    const inRow = cells.slice(row * grid.cols, (row + 1) * grid.cols);
    if (inRow.length === 0) break;
    lines.push(`Row ${row + 1}:  ${inRow.map((cell) => cell.orderName).join("   ")}`);
  }

  const counts = new Map<string, number>();
  for (const cell of cells) counts.set(cell.orderName, (counts.get(cell.orderName) ?? 0) + 1);

  lines.push("", "Per order:");
  for (const [name, count] of counts) lines.push(`  ${name}: ${count} print${count === 1 ? "" : "s"}`);

  return `${lines.join("\n")}\n`;
}
