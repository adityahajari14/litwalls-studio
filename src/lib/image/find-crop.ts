import "server-only";

import sharp from "sharp";

/**
 * Work out which part of an original a finished print file was cut from.
 *
 * A poster's crop is recorded in its job, but a job is deleted with its batch
 * while its print files live on in Drive. Laying the print over the original
 * and looking for where it fits gives the crop back, so the print can be made
 * again exactly as it was framed.
 *
 * The print is the original with its edges cut off and nothing else done to
 * it, so there are three unknowns: how big the piece is, and where it sits. All
 * of them are tried on a tiny copy, and the best answer is then narrowed down
 * on two larger ones.
 */

type Gray = { data: Float32Array; width: number; height: number };

export type FoundCrop = {
  /** The piece, as fractions of the original. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** How well it fits: 1 is the same picture, anything under ~0.98 is not. */
  match: number;
};

/** Long edge, in pixels, of the original at each pass. */
const PASSES = [128, 512, 1400] as const;
/** The least of the original's height or width a crop is expected to keep. */
const SMALLEST = 0.5;

async function gray(image: Buffer, width: number, height: number): Promise<Gray> {
  const { data } = await sharp(image)
    .resize(width, height, { fit: "fill" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: Float32Array.from(data), width, height };
}

/** Correlation of `piece` with the part of `whole` at (left, top). */
function correlation(whole: Gray, piece: Gray, left: number, top: number): number {
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;
  for (let y = 0; y < piece.height; y++) {
    let a = (top + y) * whole.width + left;
    let b = y * piece.width;
    for (let x = 0; x < piece.width; x++, a++, b++) {
      const va = whole.data[a];
      const vb = piece.data[b];
      sumA += va;
      sumB += vb;
      sumAA += va * va;
      sumBB += vb * vb;
      sumAB += va * vb;
    }
  }
  const n = piece.width * piece.height;
  const spread = Math.sqrt((sumAA - (sumA * sumA) / n) * (sumBB - (sumB * sumB) / n));
  return spread > 0 ? (sumAB - (sumA * sumB) / n) / spread : 0;
}

export async function findCrop(original: string | Buffer, print: string | Buffer): Promise<FoundCrop> {
  // One reduced grayscale copy of each: every pass works from these.
  const reduce = (input: string | Buffer) =>
    sharp(input, { limitInputPixels: false })
      .autoOrient()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .toColourspace("b-w")
      .png({ compressionLevel: 1 })
      .toBuffer({ resolveWithObject: true });
  const [whole, piece] = await Promise.all([reduce(original), reduce(print)]);
  const wholeAspect = whole.info.width / whole.info.height;
  const pieceAspect = piece.info.width / piece.info.height;

  // Everything below is in fractions of the original's height.
  let best = { height: 0, x: 0, y: 0, match: -1 };
  let previousEdge = 0;

  for (const edge of PASSES) {
    const height = Math.round(wholeAspect > 1 ? edge / wholeAspect : edge);
    const width = Math.round(height * wholeAspect);
    const base = await gray(whole.data, width, height);

    const tallest = Math.min(height, Math.floor(width / pieceAspect));
    // How far the last pass's answer can be out, in this pass's pixels.
    const slack = previousEdge ? Math.ceil(edge / previousEdge) + 1 : 0;
    const around = (value: number) => Math.round(value * height);
    const from = slack ? Math.max(1, around(best.height) - slack) : Math.ceil(tallest * SMALLEST);
    const to = slack ? Math.min(tallest, around(best.height) + slack) : tallest;

    let found = { height: 0, x: 0, y: 0, match: -1 };
    for (let h = Math.min(from, tallest); h <= to; h++) {
      const w = Math.min(width, Math.max(1, Math.round(h * pieceAspect)));
      const scaled = await gray(piece.data, w, h);
      const lastX = width - w;
      const lastY = height - h;
      const xs = slack ? [around(best.x) - slack, around(best.x) + slack] : [0, lastX];
      const ys = slack ? [around(best.y) - slack, around(best.y) + slack] : [0, lastY];
      for (let y = Math.max(0, ys[0]); y <= Math.min(lastY, ys[1]); y++) {
        for (let x = Math.max(0, xs[0]); x <= Math.min(lastX, xs[1]); x++) {
          const match = correlation(base, scaled, x, y);
          if (match > found.match) {
            found = { height: h / height, x: x / height, y: y / height, match };
          }
        }
      }
    }
    best = found;
    previousEdge = edge;
  }

  return {
    x: best.x / wholeAspect,
    y: best.y,
    width: Math.min(1, (best.height * pieceAspect) / wholeAspect),
    height: best.height,
    match: best.match,
  };
}

/**
 * The same crop at another shape, for a print file made when its size was cut
 * to a slightly different one. Keeps the full width and takes more or less of
 * the height, unless the original has no more height to give.
 */
export function reshapeCrop(
  crop: { x: number; y: number; width: number; height: number },
  source: { width: number; height: number },
  aspect: number,
): { left: number; top: number; width: number; height: number } {
  let width = crop.width * source.width;
  let height = width / aspect;
  if (height > source.height) {
    height = source.height;
    width = height * aspect;
  }
  width = Math.min(source.width, Math.round(width));
  height = Math.min(source.height, Math.round(height));
  const centreX = (crop.x + crop.width / 2) * source.width;
  const centreY = (crop.y + crop.height / 2) * source.height;
  const clamp = (value: number, max: number) => Math.round(Math.min(Math.max(value, 0), max));
  return {
    left: clamp(centreX - width / 2, source.width - width),
    top: clamp(centreY - height / 2, source.height - height),
    width,
    height,
  };
}
