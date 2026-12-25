import {
  PHOTO_FORMATS,
  PRINT_DPI,
  printLayout,
  SHEET_PIXELS,
  type PhotoFormatId,
} from "@/lib/orders/photo-formats";
import { SIZES, targetPixels } from "@/lib/print/sizes";
import type { SizeId } from "@/lib/print/types";

/**
 * What goes on a print sheet: the two papers, and every kind of piece that is
 * cut out of them.
 *
 *  - 12 × 18 paper prints 11.5″ × 17.5″. Retro and Mini Pocket prints go on it.
 *  - 13 × 19 paper prints 12.5″ × 18.5″. Every poster goes on it.
 *
 * A sheet is drawn at the size of the PRINTABLE area. Its page in the PDF is the
 * whole paper, with the sheet in the middle.
 *
 * Kept out of `photo-formats.ts` because the drift check compares every
 * paper size in that file with the storefront's.
 */

export type PaperId = "12x18" | "13x19";

export type Paper = {
  id: PaperId;
  /** "12 × 18" */
  label: string;
  /** The paper itself: the size of a page in the PDF. */
  inches: { width: number; height: number };
  /** The printable area at 300 dpi. */
  pixels: { width: number; height: number };
};

export const PAPERS: Record<PaperId, Paper> = {
  "12x18": { id: "12x18", label: "12 × 18", inches: { width: 12, height: 18 }, pixels: SHEET_PIXELS },
  "13x19": {
    id: "13x19",
    label: "13 × 19",
    inches: { width: 13, height: 19 },
    pixels: { width: Math.round(12.5 * PRINT_DPI), height: Math.round(18.5 * PRINT_DPI) },
  },
};

export const PAPER_IDS = Object.keys(PAPERS) as PaperId[];

/**
 * One panel of a split poster is its own kind of piece, and so is a poster the
 * customer asked for without a border: both are cut at the edge of the artwork.
 */
export type PosterPieceId = SizeId | `${SizeId}-panel` | `${SizeId}-borderless`;
export type PieceId = PhotoFormatId | PosterPieceId;

export type Piece = {
  id: PieceId;
  /** "A4", "A4 split panel", "Mini Pocket 2.5″ × 3.5″". */
  label: string;
  paper: PaperId;
  /** The artwork as it sits on a 300 dpi sheet, upright. */
  art: { width: number; height: number };
  /** White paper kept around the artwork, in pixels. It is cut OUTSIDE this. */
  border: number;
  /** True for 13 × 19: the art is the whole file, with nothing to cut and no room for a mark. */
  fullSheet: boolean;
};

/**
 * The white border left around each poster size, outside the full artwork,
 * unless the customer chose no border.
 *
 * All about 2% of the artwork's width, to match the 13 × 19, whose border is
 * the 0.25″ of its own paper that a printer cannot reach.
 */
export const POSTER_BORDER_MM: Record<Exclude<SizeId, "13x19">, number> = { A5: 3, A4: 4, A3: 6 };

const px = (mm: number) => Math.round((mm / 25.4) * PRINT_DPI);

type PosterForm = "bordered" | "panel" | "borderless";

function posterPiece(sizeId: SizeId, form: PosterForm): Piece {
  const label = SIZES.find((size) => size.id === sizeId)!.label;
  const fullSheet = sizeId === "13x19";
  return {
    id: posterPieceId(sizeId, form),
    label: { bordered: label, panel: `${label} split panel`, borderless: `${label} no border` }[form],
    paper: "13x19",
    // The A-series print files are 300 dpi already, so this is their own size.
    art: fullSheet ? PAPERS["13x19"].pixels : targetPixels(sizeId, "portrait"),
    border: form !== "bordered" || sizeId === "13x19" ? 0 : px(POSTER_BORDER_MM[sizeId]),
    fullSheet,
  };
}

function photoPiece(id: PhotoFormatId): Piece {
  return {
    id,
    label: PHOTO_FORMATS[id].label,
    paper: "12x18",
    // The bordered print, whole: its white border is part of the file.
    art: printLayout(PHOTO_FORMATS[id]).paper,
    border: 0,
    fullSheet: false,
  };
}

export const PIECES: Record<PieceId, Piece> = Object.fromEntries(
  [
    photoPiece("retro-a6"),
    photoPiece("retro-35x42"),
    photoPiece("mini"),
    ...SIZES.flatMap((size) => [
      posterPiece(size.id, "bordered"),
      posterPiece(size.id, "panel"),
      posterPiece(size.id, "borderless"),
    ]),
  ].map((piece) => [piece.id, piece]),
) as Record<PieceId, Piece>;

export const PIECE_IDS = Object.keys(PIECES) as PieceId[];

export function posterPieceId(sizeId: SizeId, form: PosterForm): PosterPieceId {
  return form === "bordered" ? sizeId : `${sizeId}-${form}`;
}

/** The size a poster piece is printed at: "A4-panel" → "A4". */
export function posterSizeId(piece: PosterPieceId): SizeId {
  return piece.replace(/-(panel|borderless)$/, "") as SizeId;
}
