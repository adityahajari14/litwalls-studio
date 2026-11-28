import type { CropFrame, NormRect, Pt } from "@/lib/print/types";

/**
 * Working out where to crop.
 *
 * PURE — no sharp, no filesystem. The review UI imports this to draw the crop
 * box, and the crop stage imports it to actually cut the pixels. Sharing one
 * implementation is what makes the on-screen preview exact rather than
 * approximate; two implementations would agree until one was edited.
 *
 * All rects are normalized 0..1 against the source image, so a crop chosen
 * before the upscale stage is still correct after it.
 */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * The largest rect of `targetAspect` (width/height) that fits inside an image
 * of `sourceAspect`, expressed in normalized coordinates.
 *
 * One of the two dimensions is always 1 — you can never do better than using
 * the whole of the constraining edge.
 */
export function maxRectSize(
  sourceAspect: number,
  targetAspect: number,
): { width: number; height: number } {
  if (targetAspect > sourceAspect) {
    // Target is wider than the source: width is the constraint.
    return { width: 1, height: sourceAspect / targetAspect };
  }
  // Target is taller: height is the constraint.
  return { width: targetAspect / sourceAspect, height: 1 };
}

/**
 * Choose a crop of the requested aspect ratio that keeps the subject.
 *
 * The rules, in order:
 *
 *   1. Take the largest rect of the target aspect that fits. Cropping smaller
 *      than necessary throws away resolution we may need for a big print.
 *   2. If the subject fits inside that rect, slide the rect so it contains the
 *      whole subject — nudging the window is free, and beheading the character
 *      is the single most visible failure this pipeline can produce.
 *   3. If the subject does NOT fit (a wide subject in a tall crop, say), centre
 *      the rect on the anchor instead. Something has to be cut; the anchor says
 *      what to cut around.
 *   4. Clamp to the image. A rect that hangs off the edge would make sharp's
 *      extract() throw with a message that says nothing about why.
 *
 * `subject` and `anchor` come from Gemini, or from the neutral fallback of
 * "the whole frame, centred", which reduces this to a plain centre crop.
 */
export function cropRectFor(options: {
  /** Source pixel dimensions. */
  source: { width: number; height: number };
  /** Desired width/height ratio of the crop. */
  targetAspect: number;
  /** Region that should survive, normalized. Defaults to the whole frame. */
  subject?: NormRect;
  /** Where the eye should land when the subject cannot fit. */
  anchor?: Pt;
}): NormRect {
  const sourceAspect = options.source.width / options.source.height;
  const { width, height } = maxRectSize(sourceAspect, options.targetAspect);

  const subject = options.subject ?? { x: 0, y: 0, width: 1, height: 1 };
  const anchor = options.anchor ?? {
    x: subject.x + subject.width / 2,
    y: subject.y + subject.height / 2,
  };

  // Start centred on the anchor, then correct.
  let x = anchor.x - width / 2;
  let y = anchor.y - height / 2;

  // Rule 2: if the subject fits, make sure we actually contain it. Pulling the
  // window right to reveal a subject's left edge, and vice versa.
  if (subject.width <= width) {
    if (subject.x < x) x = subject.x;
    if (subject.x + subject.width > x + width) {
      x = subject.x + subject.width - width;
    }
  }
  if (subject.height <= height) {
    if (subject.y < y) y = subject.y;
    if (subject.y + subject.height > y + height) {
      y = subject.y + subject.height - height;
    }
  }

  // Rule 4: never hang off the edge.
  x = clamp(x, 0, 1 - width);
  y = clamp(y, 0, 1 - height);

  return { x, y, width, height };
}

/**
 * Convert a normalized rect to whole pixels for sharp's `extract`.
 *
 * Rounded, then clamped so rounding can never push the region past the last
 * row or column — sharp rejects an out-of-bounds extract with an error that
 * mentions neither the rect nor the image, and it is an infuriating half hour
 * to track down.
 *
 * Width and height are floored to at least 1: a degenerate rect from a
 * mis-parsed focal box should produce a bad-looking crop, not a hard failure
 * that stops a batch.
 */
export function toPixelRect(
  rect: NormRect,
  source: { width: number; height: number },
): { left: number; top: number; width: number; height: number } {
  const width = Math.max(1, Math.round(rect.width * source.width));
  const height = Math.max(1, Math.round(rect.height * source.height));
  const left = clamp(
    Math.round(rect.x * source.width),
    0,
    Math.max(0, source.width - width),
  );
  const top = clamp(
    Math.round(rect.y * source.height),
    0,
    Math.max(0, source.height - height),
  );
  return { left, top, width, height };
}

/** Whether a rect is inside the unit square and has real area. */
export function isValidRect(rect: NormRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x >= -1e-9 &&
    rect.y >= -1e-9 &&
    rect.x + rect.width <= 1 + 1e-9 &&
    rect.y + rect.height <= 1 + 1e-9
  );
}

/**
 * The smallest zoom a frame may use. Below this a crop throws away so much of
 * the master that the print goes soft, and it is almost always a model
 * mistaking "the subject" for "the picture".
 */
export const MIN_FRAME_SCALE = 0.5;

/**
 * The rect a frame cuts for one shape: the largest window of `targetAspect`
 * that fits, shrunk by `scale`, centred on the frame and slid back inside the
 * image if it would hang off an edge.
 */
export function rectFromFrame(
  frame: CropFrame,
  source: { width: number; height: number },
  targetAspect: number,
): NormRect {
  const max = maxRectSize(source.width / source.height, targetAspect);
  const scale = clamp(frame.scale, MIN_FRAME_SCALE, 1);
  const width = max.width * scale;
  const height = max.height * scale;
  return {
    x: clamp(frame.cx - width / 2, 0, 1 - width),
    y: clamp(frame.cy - height / 2, 0, 1 - height),
    width,
    height,
  };
}

/**
 * The frame a rect of `targetAspect` represents — the inverse of
 * `rectFromFrame`, so a crop dragged on one size can be carried to the rest.
 */
export function frameFromRect(
  rect: NormRect,
  source: { width: number; height: number },
  targetAspect: number,
): CropFrame {
  const max = maxRectSize(source.width / source.height, targetAspect);
  // Both ratios agree for a rect of exactly this aspect; averaging them keeps
  // a rect that is a hair off from favouring one edge.
  const scale = (rect.width / max.width + rect.height / max.height) / 2;
  return {
    cx: rect.x + rect.width / 2,
    cy: rect.y + rect.height / 2,
    scale: clamp(scale, MIN_FRAME_SCALE, 1),
  };
}

/**
 * Adjust a frame so its rect for `targetAspect` contains `subject` — zooming
 * out first, then sliding — as far as the image allows.
 *
 * A model asked to "keep the whole car" will still sometimes return a box
 * that clips both wings. Checking that against the subject box it found
 * earlier is cheap and does not depend on a second model being reachable.
 *
 * Mirrors `cropRectFor`: an axis where the subject cannot fit even at full
 * size is left alone, since sliding there only trades one cut for another.
 * Position is only changed on an axis that actually had to move, so a frame
 * pinned against an edge for one shape keeps its value for the others.
 */
export function frameContaining(
  frame: CropFrame,
  subject: NormRect,
  source: { width: number; height: number },
  targetAspect: number,
): CropFrame {
  const max = maxRectSize(source.width / source.height, targetAspect);
  const needed = Math.min(
    1,
    Math.max(subject.width / max.width, subject.height / max.height),
  );
  const scale = clamp(Math.max(frame.scale, needed), MIN_FRAME_SCALE, 1);
  const rect = rectFromFrame({ ...frame, scale }, source, targetAspect);

  let { x, y } = rect;
  if (subject.width <= rect.width + 1e-9) {
    if (subject.x < x) x = subject.x;
    if (subject.x + subject.width > x + rect.width) {
      x = subject.x + subject.width - rect.width;
    }
  }
  if (subject.height <= rect.height + 1e-9) {
    if (subject.y < y) y = subject.y;
    if (subject.y + subject.height > y + rect.height) {
      y = subject.y + subject.height - rect.height;
    }
  }

  return {
    cx: Math.abs(x - rect.x) > 1e-9 ? x + rect.width / 2 : frame.cx,
    cy: Math.abs(y - rect.y) > 1e-9 ? y + rect.height / 2 : frame.cy,
    scale,
  };
}

/** The mean of several frames: one crop that every size can share. */
export function averageFrames(frames: readonly CropFrame[]): CropFrame | null {
  if (frames.length === 0) return null;
  const sum = frames.reduce(
    (acc, f) => ({ cx: acc.cx + f.cx, cy: acc.cy + f.cy, scale: acc.scale + f.scale }),
    { cx: 0, cy: 0, scale: 0 },
  );
  return {
    cx: sum.cx / frames.length,
    cy: sum.cy / frames.length,
    scale: clamp(sum.scale / frames.length, MIN_FRAME_SCALE, 1),
  };
}

/**
 * Force a rect to an exact aspect ratio, keeping its centre.
 *
 * A model returns a box that is approximately the right shape; the renderer
 * needs it exact, or the output is stretched. Shrinking to fit rather than
 * growing guarantees the result still lies inside the image.
 */
export function conformToAspect(
  rect: NormRect,
  targetAspect: number,
  source: { width: number; height: number },
): NormRect {
  // Aspect is measured in PIXELS, so a rect in normalized space has to be
  // scaled by the source dimensions before comparing.
  const pxWidth = rect.width * source.width;
  const pxHeight = rect.height * source.height;
  const current = pxWidth / pxHeight;

  let width = rect.width;
  let height = rect.height;

  if (current > targetAspect) {
    width = (pxHeight * targetAspect) / source.width;
  } else {
    height = pxWidth / targetAspect / source.height;
  }

  width = Math.min(width, 1);
  height = Math.min(height, 1);
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  return {
    x: clamp(cx - width / 2, 0, Math.max(0, 1 - width)),
    y: clamp(cy - height / 2, 0, Math.max(0, 1 - height)),
    width,
    height,
  };
}
