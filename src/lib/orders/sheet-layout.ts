import { PRINT_DPI } from "@/lib/orders/photo-formats";
import { PAPERS, PIECES, type PaperId, type PieceId } from "@/lib/orders/pieces";

/**
 * Which prints go on which sheet, where on it, and the marks that go with them.
 * Pure — no images, no disk — so the arithmetic is tested directly, and the
 * preview and the finished sheets come from the same plan.
 *
 * The layout rules, all of them about being able to cut the sheet apart:
 *
 *  - Prints are true size. A sheet is filled in rows; a row holds one kind of
 *    piece, but a sheet can hold rows of different kinds. Every cut is
 *    straight: rows apart first, then the pieces in each row.
 *  - A piece is turned a quarter turn when that fits more of them (Mini Pocket
 *    and A4 do).
 *  - On 12 × 18 paper nothing goes closer to the edge of the file than the safe
 *    margin: 0.2 in unless `ORDERS_SHEET_MARGIN_IN` says otherwise. The
 *    13 × 19 paper has none, because a 13 × 19 poster fills its whole file.
 *  - A poster's cell is its artwork PLUS its white border, so the cut marks sit
 *    outside the border and the artwork is never cut into.
 *  - Nothing is ever drawn inside a piece. Marks are laid down first and the
 *    pieces go on top.
 */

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
const MIN_GUTTER_Y = 20; // 0.07″

/** How far a cut mark reaches past a piece, where the paper allows. */
export const MARK_REACH = 60; // 0.2″
/** Thickness of a cut mark, in pixels (about 0.17 mm). */
export const MARK_THICKNESS = 2;

/** The order number's dot size, and the clear space between it and its print. */
export const LABEL_SCALE = 4;
export const LABEL_CLEARANCE = 6;

export type Rect = { x: number; y: number; width: number; height: number };

export function paperMargin(paper: PaperId): number {
  return paper === "12x18" ? safeMarginPixels() : 0;
}

/* ------------------------------------------------------------------ one row */

export type RowSpec = {
  piece: PieceId;
  /** Pieces in a full row. */
  cols: number;
  /** One cell as it lies on the sheet: border included, already turned. */
  cell: { width: number; height: number };
  /** True when pieces lie on their side. */
  turned: boolean;
  /** Rows of this kind alone that fit on a sheet. */
  perSheet: number;
};

/** How a row of one kind of piece is laid out on its paper. */
export function rowSpec(pieceId: PieceId): RowSpec {
  const piece = PIECES[pieceId];
  const { width, height } = PAPERS[piece.paper].pixels;
  const margin = paperMargin(piece.paper);
  const w = piece.art.width + 2 * piece.border;
  const h = piece.art.height + 2 * piece.border;

  const lay = (cell: { width: number; height: number }, turned: boolean): RowSpec => ({
    piece: pieceId,
    cols: Math.floor((width - 2 * margin) / cell.width),
    cell,
    turned,
    perSheet: Math.floor((height - 2 * margin) / cell.height),
  });

  // Upright, or turned a quarter turn if that fits more. Upright wins a tie.
  const upright = lay({ width: w, height: h }, false);
  const turned = lay({ width: h, height: w }, true);
  return turned.cols * turned.perSheet > upright.cols * upright.perSheet ? turned : upright;
}

/** Pieces of one kind on a sheet of their own. */
export function sheetCapacity(pieceId: PieceId): number {
  const spec = rowSpec(pieceId);
  return spec.cols * spec.perSheet;
}

/** Whether these rows share one sheet. */
export function rowsFit(rows: RowSpec[]): boolean {
  if (rows.length === 0) return true;
  const paper = PIECES[rows[0].piece].paper;
  const usable = PAPERS[paper].pixels.height - 2 * paperMargin(paper);
  const used = rows.reduce((sum, row) => sum + row.cell.height, 0);
  // Rows whose pieces line up can touch: the same cuts run through both. Rows
  // that do not line up need a gap for each to carry its own marks.
  const lineUp = rows.every(
    (row) => row.cols === rows[0].cols && row.cell.width === rows[0].cell.width,
  );
  return used + (lineUp ? 0 : (rows.length + 1) * MIN_GUTTER_Y) <= usable;
}

/* --------------------------------------------------------- rows onto sheets */

/** Above this many combinations, whole sheets of one kind are set aside first. */
const MAX_STATES = 60_000;

/**
 * Share rows out over sheets: for each sheet, how many rows of each kind.
 * Always the fewest sheets the rows can go on.
 */
export function packRows(specs: RowSpec[], counts: number[]): number[][] {
  const left = [...counts];
  const sheets: number[][] = [];

  // A very large job: full sheets of one kind are as tight as it gets, so set
  // some aside until the rest is small enough to work out exactly.
  const states = () => left.reduce((product, count) => product * (count + 1), 1);
  while (states() > MAX_STATES) {
    const most = left.indexOf(Math.max(...left));
    const take = Math.min(left[most], specs[most].perSheet);
    sheets.push(left.map((_, i) => (i === most ? take : 0)));
    left[most] -= take;
  }

  // Every mix of rows that shares a sheet, fullest first.
  const mixes: number[][] = [];
  const grow = (mix: number[], from: number) => {
    for (let i = from; i < specs.length; i += 1) {
      const next = mix.map((count, at) => (at === i ? count + 1 : count));
      if (!rowsFit(specs.flatMap((spec, at) => Array<RowSpec>(next[at]).fill(spec)))) continue;
      mixes.push(next);
      grow(next, i);
    }
  };
  grow(
    specs.map(() => 0),
    0,
  );
  const heightOf = (mix: number[]) =>
    mix.reduce((sum, count, i) => sum + count * specs[i].cell.height, 0);
  mixes.sort((a, b) => heightOf(b) - heightOf(a));

  // Fewest sheets for every smaller job, built up to this one.
  const strides: number[] = [];
  let size = 1;
  for (const count of left) {
    strides.push(size);
    size *= count + 1;
  }
  const best = new Int32Array(size).fill(-1);
  const via = new Int32Array(size).fill(-1);
  best[0] = 0;
  for (let state = 1; state < size; state += 1) {
    const have = left.map((count, i) => Math.floor(state / strides[i]) % (count + 1));
    mixes.forEach((mix, index) => {
      if (mix.some((count, i) => count > have[i])) return;
      const before = best[state - mix.reduce((sum, count, i) => sum + count * strides[i], 0)];
      if (before < 0) return;
      if (best[state] < 0 || before + 1 < best[state]) {
        best[state] = before + 1;
        via[state] = index;
      }
    });
  }

  let state = size - 1;
  while (state > 0) {
    const mix = mixes[via[state]];
    if (!mix) throw new Error("A print is too large for its sheet.");
    sheets.push(mix);
    state -= mix.reduce((sum, count, i) => sum + count * strides[i], 0);
  }
  return sheets;
}

/* ---------------------------------------------------------------- the sheets */

export type Placed<T> = {
  entry: T;
  piece: PieceId;
  /** The whole piece, border included: what is cut out. */
  cell: Rect;
  /** The artwork inside it. */
  art: Rect;
};

export type SheetRow<T> = {
  spec: RowSpec;
  gapX: number;
  /** Clear paper above and below the row that its own marks may use. */
  above: number;
  below: number;
  /** True when the rows of this sheet touch. */
  touching: boolean;
  placed: Placed<T>[];
};

export type Sheet<T> = { paper: PaperId; rows: SheetRow<T>[] };

export function sheetPieces<T>(sheet: Sheet<T>): Placed<T>[] {
  return sheet.rows.flatMap((row) => row.placed);
}

/** Lay one sheet's rows out, tallest first. `rows` hold at most a full row of entries each. */
export function layoutSheet<T>(
  paper: PaperId,
  rows: { spec: RowSpec; entries: T[] }[],
): Sheet<T> {
  const margin = paperMargin(paper);
  const { width, height } = PAPERS[paper].pixels;
  const usable = { width: width - 2 * margin, height: height - 2 * margin };
  const ordered = [...rows].sort((a, b) => b.spec.cell.height - a.spec.cell.height);

  const spareY = usable.height - ordered.reduce((sum, row) => sum + row.spec.cell.height, 0);
  const even = Math.floor(spareY / (ordered.length + 1));
  // Posters keep the whole gap: their order numbers go in it.
  const gapY = even < MIN_GUTTER_Y ? 0 : paper === "12x18" ? Math.min(even, MAX_GUTTER_Y) : even;
  let y = margin + Math.floor((spareY - (ordered.length - 1) * gapY) / 2);
  const outer = y - margin;

  return {
    paper,
    rows: ordered.map(({ spec, entries }, index) => {
      const { border } = PIECES[spec.piece];
      const spareX = usable.width - spec.cols * spec.cell.width;
      const gapX = Math.min(Math.floor(spareX / (spec.cols + 1)), MAX_GUTTER_X);
      const originX = margin + Math.floor((spareX - (spec.cols - 1) * gapX) / 2);

      // Half the gap each, so a mark is plainly one row's or the other's; a gap
      // too thin to halve is shared.
      const share = gapY >= MARK_REACH ? Math.floor(gapY / 2) : gapY;
      const row: SheetRow<T> = {
        spec,
        gapX,
        above: index === 0 ? outer : share,
        below: index === ordered.length - 1 ? outer : share,
        touching: gapY === 0,
        placed: entries.map((entry, col) => {
          const cell = {
            x: originX + col * (spec.cell.width + gapX),
            y,
            width: spec.cell.width,
            height: spec.cell.height,
          };
          return {
            entry,
            piece: spec.piece,
            cell,
            art: {
              x: cell.x + border,
              y: cell.y + border,
              width: cell.width - 2 * border,
              height: cell.height - 2 * border,
            },
          };
        }),
      };
      y += spec.cell.height + gapY;
      return row;
    }),
  };
}

/**
 * Every sheet a set of prints needs: 12 × 18 paper first, then 13 × 19.
 *
 * Entries keep the order they come in, so an order's prints run side by side.
 */
export function planSheets<T extends { piece: PieceId }>(entries: T[]): Sheet<T>[] {
  const sheets: Sheet<T>[] = [];

  for (const paper of Object.keys(PAPERS) as PaperId[]) {
    const kinds = (Object.keys(PIECES) as PieceId[]).filter((id) => PIECES[id].paper === paper);
    const lines = kinds
      .map((kind) => {
        const spec = rowSpec(kind);
        const own = entries.filter((entry) => entry.piece === kind);
        const rows: T[][] = [];
        for (let at = 0; at < own.length; at += Math.max(1, spec.cols)) {
          rows.push(own.slice(at, at + Math.max(1, spec.cols)));
        }
        return { spec, rows };
      })
      .filter((line) => line.rows.length > 0);

    // Pieces that take a sheet each need no working out, and leaving them out
    // keeps the working out small.
    const alone = lines.filter((line) => line.spec.perSheet === 1);
    const shared = lines.filter((line) => line.spec.perSheet !== 1);

    if (shared.length > 0) {
      const plan = packRows(
        shared.map((line) => line.spec),
        shared.map((line) => line.rows.length),
      );
      const next = shared.map(() => 0);
      for (const mix of plan) {
        sheets.push(
          layoutSheet(
            paper,
            mix.flatMap((count, i) =>
              Array.from({ length: count }, () => ({
                spec: shared[i].spec,
                entries: shared[i].rows[next[i]++],
              })),
            ),
          ),
        );
      }
    }
    for (const { spec, rows } of alone) {
      for (const row of rows) sheets.push(layoutSheet(paper, [{ spec, entries: row }]));
    }
  }

  return sheets;
}

/**
 * What a sheet still has space for, one kind at a time ("1 more A4, or 2 more
 * A5"). Split panels are left out: they come three at a time.
 */
export function roomLeft<T>(sheet: Sheet<T>): { piece: PieceId; count: number }[] {
  const kinds = (Object.keys(PIECES) as PieceId[]).filter(
    (id) => PIECES[id].paper === sheet.paper && !id.endsWith("-panel"),
  );
  return kinds.flatMap((piece) => {
    const spec = rowSpec(piece);
    let count = sheet.rows
      .filter((row) => row.spec.piece === piece)
      .reduce((sum, row) => sum + spec.cols - row.placed.length, 0);
    const rows = sheet.rows.map((row) => row.spec);
    while (spec.cols > 0 && rowsFit([...rows, spec])) {
      rows.push(spec);
      count += spec.cols;
    }
    return count > 0 ? [{ piece, count }] : [];
  });
}

/* ---------------------------------------------------------------- order numbers */

/** A 5 × 7 dot font: just the characters a label is made of ("#1012 2/3"). */
const GLYPHS: Record<string, string[]> = {
  "#": [".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."],
  "/": ["....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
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
export function labelText(text: string): string {
  return [...text]
    .filter((char) => char in GLYPHS)
    .join("")
    .trim();
}

/** A label's length along the text, and its thickness. */
export function labelSize(text: string, scale = LABEL_SCALE): { length: number; thickness: number } {
  return {
    length: text.length === 0 ? 0 : (text.length * (GLYPH_COLS + 1) - 1) * scale,
    thickness: GLYPH_ROWS * scale,
  };
}

/**
 * Where an order number goes, always outside the piece.
 *
 * Retro and mini prints: against the left edge, in the gutter, running upward.
 * Posters: above the piece, in the gap between rows, reading normally.
 */
export function labelRect(paper: PaperId, cell: Rect, text: string, scale = LABEL_SCALE): Rect {
  const { length, thickness } = labelSize(text, scale);
  if (paper === "12x18") {
    return {
      x: cell.x - LABEL_CLEARANCE - thickness,
      y: cell.y + Math.floor((cell.height - length) / 2),
      width: thickness,
      height: length,
    };
  }
  return {
    x: cell.x + Math.floor((cell.width - length) / 2),
    y: cell.y - LABEL_CLEARANCE * 2 - thickness,
    width: length,
    height: thickness,
  };
}

/** The dots of a label, as small squares, filling `rect` the way it runs. */
export function labelDots(paper: PaperId, text: string, rect: Rect, scale = LABEL_SCALE): Rect[] {
  const dots: Rect[] = [];
  const upward = paper === "12x18";

  [...text].forEach((char, index) => {
    GLYPHS[char]?.forEach((line, row) => {
      [...line].forEach((mark, column) => {
        if (mark !== "#") return;
        const along = index * (GLYPH_COLS + 1) + column;
        dots.push({
          x: rect.x + (upward ? row : along) * scale,
          y: upward ? rect.y + rect.height - (along + 1) * scale : rect.y + row * scale,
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
 * The cut marks for a sheet, as thin rectangles just outside each piece.
 *
 * On the 12 × 18 paper they run along every print edge and out past it; where
 * rows touch, the line sits on the shared boundary, which the prints hide, and
 * shows only in the side margins and gutters. Posters get corner ticks only, so
 * a cut that is a hair wide never leaves a grey line along the white border.
 *
 * Marks stay in their own row's space: on a mixed sheet the row above or below
 * is cut in different places.
 */
export function cutMarks<T>(sheet: Sheet<T>): Rect[] {
  const t = MARK_THICKNESS;
  const margin = paperMargin(sheet.paper);
  const { width } = PAPERS[sheet.paper].pixels;
  const marks = new Map<string, Rect>();
  const add = (rect: Rect) => {
    if (rect.width > 0 && rect.height > 0) {
      marks.set(`${rect.x},${rect.y},${rect.width},${rect.height}`, rect);
    }
  };

  for (const row of sheet.rows) {
    if (row.placed.length === 0 || PIECES[row.spec.piece].fullSheet) continue;
    const up = Math.min(MARK_REACH, row.above);
    const down = Math.min(MARK_REACH, row.below);

    if (sheet.paper === "12x18") {
      const first = row.placed[0].cell;
      const last = row.placed[row.placed.length - 1].cell;
      const x1 = Math.max(margin, first.x - MARK_REACH);
      const x2 = Math.min(width - margin, last.x + last.width + MARK_REACH);

      for (const { cell } of row.placed) {
        for (const x of [cell.x - t, cell.x + cell.width]) {
          add({ x, y: cell.y - up, width: t, height: cell.height + up + down });
        }
      }
      const ys = row.touching
        ? [first.y - 1, first.y + first.height - 1]
        : [first.y - t, first.y + first.height];
      for (const y of ys) add({ x: x1, y, width: x2 - x1, height: t });
      continue;
    }

    for (const { cell } of row.placed) {
      const right = cell.x + cell.width;
      const bottom = cell.y + cell.height;
      const x1 = Math.max(margin, cell.x - Math.min(MARK_REACH, row.gapX || MARK_REACH));
      const x2 = Math.min(width - margin, right + Math.min(MARK_REACH, row.gapX || MARK_REACH));
      for (const y of [cell.y - t, bottom]) {
        add({ x: x1, y, width: cell.x - x1, height: t });
        add({ x: right, y, width: x2 - right, height: t });
      }
      for (const x of [cell.x - t, right]) {
        add({ x, y: cell.y - up, width: t, height: up });
        add({ x, y: bottom, width: t, height: down });
      }
    }
  }

  return [...marks.values()];
}
