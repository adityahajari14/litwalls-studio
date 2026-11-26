import "server-only";

import sharp from "sharp";

import {
  askGemini,
  defaultModel,
  geminiConfigured,
  prepareImage,
} from "@/lib/gemini/client";
import {
  averageFrames,
  conformToAspect,
  cropRectFor,
  frameFromRect,
  maxRectSize,
  rectFromFrame,
  toPixelRect,
} from "@/lib/image/crop-rect";
import type {
  AiCrop,
  CropFrame,
  CropReviewStatus,
  FocalPoint,
  NormRect,
  PosterKind,
  SizeId,
} from "@/lib/print/types";

/**
 * The model's crop for a poster, at EVERY size, checked by a second model.
 *
 *   1. PROPOSE — one call per distinct print shape (A-series is one shape,
 *      13×19 another), each asking for the best picture at that shape.
 *   2. AVERAGE — the proposals become one shared frame (centre + zoom), so
 *      every size is cut from the same framing. This is also what lets a
 *      human drag the crop on one size and have the others follow.
 *   3. REVIEW — a second, stronger model sees the whole artwork with the crop
 *      outlined, plus exactly what each size will print. It passes the crop
 *      or returns a corrected one, which is reviewed again, up to
 *      MAX_REVIEW_ROUNDS. Still failing after that is flagged for a human.
 *
 * Every step degrades rather than fails: no proposal falls back to the
 * geometric crop (which is still reviewed), no reviewer leaves the crop
 * "unreviewed", and no Gemini at all returns null so the renderer uses the
 * geometric crop. A worse crop is a far better outcome than a dead batch.
 */

/**
 * The reviewer. Defaults to full Flash rather than Flash-Lite: judging a crop
 * ("is that a face on the seam?", "is the title clipped?") is exactly the
 * visual reasoning the lighter model is weakest at, and it is one or two calls
 * per poster. GEMINI_REVIEW_MODEL overrides.
 */
const DEFAULT_REVIEW_MODEL = "gemini-3.5-flash";

/** Review passes before giving up and flagging the poster for a human. */
const MAX_REVIEW_ROUNDS = 3;

/** Long edge of the working copy the previews are cut from. */
const WORK_EDGE = 1600;
/** Long edge of each preview sent to the reviewer. */
const PREVIEW_EDGE = 768;

/**
 * Set once the configured review model has been refused (unknown model,
 * no access), so every later poster goes straight to the default model
 * instead of paying for a failed call first.
 */
let reviewModelRefused = false;

function reviewModel(): string {
  if (reviewModelRefused) return defaultModel();
  return process.env.GEMINI_REVIEW_MODEL || DEFAULT_REVIEW_MODEL;
}

export type CropShape = {
  /** width / height in pixels. */
  aspect: number;
  sizeIds: SizeId[];
  labels: string[];
};

const SAME_SHAPE = 0.01;

/** Sizes grouped by shape, most sizes first — the first is the "primary". */
export function cropShapes(
  sizes: readonly { id: SizeId; label: string }[],
  aspectOf: (sizeId: SizeId) => number,
): CropShape[] {
  // Within 1% counts as one shape: the A-series pixel sizes round to
  // slightly different ratios (A5 0.7048, A3 0.7071) that no one could tell
  // apart, and asking about each would triple the calls for nothing.
  const shapes: CropShape[] = [];
  for (const size of sizes) {
    const aspect = aspectOf(size.id);
    let shape = shapes.find((s) => Math.abs(s.aspect - aspect) / aspect < SAME_SHAPE);
    if (!shape) {
      shape = { aspect, sizeIds: [], labels: [] };
      shapes.push(shape);
    }
    shape.sizeIds.push(size.id);
    shape.labels.push(size.label);
  }
  return shapes.sort((a, b) => b.sizeIds.length - a.sizeIds.length);
}

const BOX_SCHEMA = {
  type: "array",
  items: { type: "integer" },
  minItems: 4,
  maxItems: 4,
} as const;

/** Gemini's [ymin, xmin, ymax, xmax] in 0-1000, y first, to a 0..1 rect. */
export function parseBox(value: unknown): NormRect | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [ymin, xmin, ymax, xmax] = value.map(Number);
  if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) return null;

  const x = Math.min(xmin, xmax) / 1000;
  const y = Math.min(ymin, ymax) / 1000;
  const width = Math.abs(xmax - xmin) / 1000;
  const height = Math.abs(ymax - ymin) / 1000;

  // A sliver means the model misread the format; better no answer.
  if (width < 0.1 || height < 0.1) return null;
  if (x < -0.02 || y < -0.02 || x + width > 1.02 || y + height > 1.02) return null;

  const cx = Math.max(0, x);
  const cy = Math.max(0, y);
  return {
    x: cx,
    y: cy,
    width: Math.min(width, 1 - cx),
    height: Math.min(height, 1 - cy),
  };
}

function toBox(rect: NormRect): string {
  const r = (n: number) => Math.round(n * 1000);
  return `[${r(rect.y)}, ${r(rect.x)}, ${r(rect.y + rect.height)}, ${r(rect.x + rect.width)}]`;
}

function shapeWords(aspect: number): string {
  return aspect >= 1
    ? `${aspect.toFixed(3)}:1 (wider than tall)`
    : `1:${(1 / aspect).toFixed(3)} (taller than wide)`;
}

/** The largest window of a shape, in the model's 0-1000 units. */
function unitsFor(aspect: number, source: { width: number; height: number }) {
  const max = maxRectSize(source.width / source.height, aspect);
  return { w: Math.round(max.width * 1000), h: Math.round(max.height * 1000) };
}

// ─── 1. Propose ─────────────────────────────────────────────────────────────

const PROPOSE_SCHEMA = {
  type: "object",
  properties: { box_2d: BOX_SCHEMA, reason: { type: "string" } },
  required: ["box_2d"],
} as const;

function proposePrompt(options: {
  shape: CropShape;
  kind: PosterKind;
  source: { width: number; height: number };
  focal: FocalPoint | null;
}): string {
  const { shape, kind, source, focal } = options;
  const units = unitsFor(shape.aspect, source);
  return [
    `This poster artwork will be printed at ${shape.labels.join(", ")}: a sheet`,
    `of ${shapeWords(shape.aspect)}. Choose the crop a professional print`,
    "studio would choose for that shape.",
    "",
    ...(kind === "split3"
      ? [
          "It is printed across THREE side-by-side panels: the crop is cut into",
          "three equal vertical strips. Nothing important — above all a face or",
          "eyes — may sit on the two seams, at 1/3 and 2/3 across the crop.",
          "",
        ]
      : []),
    "Rules, most important first:",
    "1. Never cut through a face or head. Keep the main subject whole whenever",
    "   it can fit; if it cannot, keep the face and upper body.",
    "2. Text, titles, logos and signatures go entirely inside the crop or",
    "   entirely outside it — never a clipped letter.",
    "3. As LARGE as possible. Everything cropped away is print resolution lost.",
    "   Only go tighter than the largest window to remove a plain border, frame,",
    "   scan edge or watermark — or when that is the only way to keep rule 1.",
    "4. Balanced framing: do not jam the subject against an edge unless the",
    "   original composition already does.",
    "",
    ...(focal && focal.source === "gemini"
      ? [
          `A first pass located the main subject at ${toBox(focal.subject)}`,
          "([ymin, xmin, ymax, xmax], 0-1000). Use it as a hint, not a rule.",
          "",
        ]
      : []),
    "Return JSON:",
    '- "box_2d": [ymin, xmin, ymax, xmax], integers 0-1000 normalized to this',
    "  image. In these units the largest crop of the right shape is",
    `  ${units.w} wide by ${units.h} tall. Your box MUST keep that same`,
    `  width:height proportion (${units.w}:${units.h}); scale both down equally`,
    "  only if rule 3 allows.",
    '- "reason": under 15 words — what you kept and why.',
  ].join("\n");
}

async function propose(options: {
  image: { data: string; mimeType: string };
  shape: CropShape;
  kind: PosterKind;
  source: { width: number; height: number };
  focal: FocalPoint | null;
  sourceName: string;
}): Promise<{ frame: CropFrame; reason: string } | null> {
  const result = await askGemini<{ rect: NormRect; reason: string }>({
    prompt: proposePrompt(options),
    image: options.image,
    schema: PROPOSE_SCHEMA as unknown as Record<string, unknown>,
    parse: (value) => {
      if (typeof value !== "object" || value === null) return null;
      const raw = value as Record<string, unknown>;
      const rect = parseBox(raw.box_2d);
      if (!rect) return null;
      return { rect, reason: typeof raw.reason === "string" ? raw.reason : "" };
    },
  });
  if (!result.ok) {
    console.warn(`crop propose (${options.sourceName}, ${options.shape.labels.join("/")}): ${result.error}`);
    return null;
  }
  const rect = conformToAspect(result.value.rect, options.shape.aspect, options.source);
  return {
    frame: frameFromRect(rect, options.source, options.shape.aspect),
    reason: result.value.reason,
  };
}

// ─── 3. Review ──────────────────────────────────────────────────────────────

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["good", "fix"] },
    notes: { type: "string" },
    box_2d: BOX_SCHEMA,
  },
  required: ["verdict", "notes"],
} as const;

type Review = { verdict: "good" | "fix"; notes: string; rect: NormRect | null };

function reviewPrompt(options: {
  shapes: CropShape[];
  kind: PosterKind;
  source: { width: number; height: number };
}): string {
  const { shapes, kind, source } = options;
  const primary = shapes[0];
  const units = unitsFor(primary.aspect, source);
  return [
    "You are the quality check on a crop another model chose for a printed",
    "poster. Be strict: this exact file is printed and sold.",
    "",
    `Image 1: the whole artwork. The red box is the proposed crop for ${primary.labels.join(", ")}.`,
    ...shapes.map(
      (shape, i) =>
        `Image ${i + 2}: exactly what prints at ${shape.labels.join(", ")}.`,
    ),
    ...(kind === "split3"
      ? ["White lines mark where the three printed panels divide."]
      : []),
    "",
    'Answer "fix" if ANY of these is true at any size:',
    "- a face or head is cut, or the main subject is cut where the artwork had",
    "  room to keep it",
    "- any text, title, logo or signature is partly clipped",
    ...(kind === "split3" ? ["- a panel seam runs through a face or eyes"] : []),
    "- something clearly important was cropped away while empty background",
    "  was kept",
    "- the crop is zoomed in further than it needs to be (resolution wasted)",
    "- the framing is badly off balance",
    'Otherwise answer "good". Do not ask for changes that are only taste.',
    "",
    "Return JSON:",
    '- "verdict": "good" or "fix".',
    '- "notes": under 20 words — what is wrong, or what you checked.',
    '- "box_2d": ONLY with "fix" — your corrected crop on Image 1, as',
    "  [ymin, xmin, ymax, xmax] integers 0-1000. The largest crop of the right",
    `  shape is ${units.w} wide by ${units.h} tall in these units; keep that`,
    `  ${units.w}:${units.h} proportion, scaling both down equally only if needed.`,
  ].join("\n");
}

/** A downscaled copy of the master, decoded once and cut many times. */
type WorkImage = { buffer: Buffer; width: number; height: number };

async function workImage(master: string): Promise<WorkImage> {
  const { data, info } = await sharp(master)
    .resize(WORK_EDGE, WORK_EDGE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer({ resolveWithObject: true });
  return { buffer: data, width: info.width, height: info.height };
}

function encode(buffer: Buffer) {
  return { data: buffer.toString("base64"), mimeType: "image/jpeg" };
}

/** The whole artwork with the crop outlined, and seams for a split. */
async function overview(work: WorkImage, rect: NormRect, kind: PosterKind) {
  const { width: w, height: h } = work;
  const stroke = Math.max(3, Math.round(Math.max(w, h) / 200));
  const px = { x: rect.x * w, y: rect.y * h, w: rect.width * w, h: rect.height * h };
  const seams =
    kind === "split3"
      ? [1, 2]
          .map((i) => px.x + (px.w * i) / 3)
          .map(
            (x) =>
              `<line x1="${x}" y1="${px.y}" x2="${x}" y2="${px.y + px.h}" stroke="white" stroke-width="${Math.max(2, stroke / 2)}"/>`,
          )
          .join("")
      : "";
  const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect x="${px.x}" y="${px.y}" width="${px.w}" height="${px.h}" fill="none" stroke="red" stroke-width="${stroke}"/>${seams}</svg>`;
  const buffer = await sharp(work.buffer)
    .composite([{ input: Buffer.from(svg) }])
    .resize(1024, 1024, { fit: "inside" })
    .jpeg({ quality: 85 })
    .toBuffer();
  return encode(buffer);
}

/** Exactly what one shape prints, small. */
async function preview(work: WorkImage, rect: NormRect, kind: PosterKind) {
  const cut = toPixelRect(rect, work);
  let image = sharp(work.buffer)
    .extract(cut)
    .resize(PREVIEW_EDGE, PREVIEW_EDGE, { fit: "inside" });
  if (kind === "split3") {
    const { data, info } = await image.toBuffer({ resolveWithObject: true });
    const lines = [1, 2]
      .map((i) => (info.width * i) / 3)
      .map((x) => `<line x1="${x}" y1="0" x2="${x}" y2="${info.height}" stroke="white" stroke-width="2"/>`)
      .join("");
    image = sharp(data).composite([
      {
        input: Buffer.from(
          `<svg width="${info.width}" height="${info.height}" xmlns="http://www.w3.org/2000/svg">${lines}</svg>`,
        ),
      },
    ]);
  }
  return encode(await image.jpeg({ quality: 85 }).toBuffer());
}

async function review(options: {
  work: WorkImage;
  frame: CropFrame;
  shapes: CropShape[];
  kind: PosterKind;
  source: { width: number; height: number };
  sourceName: string;
}): Promise<Review | null> {
  const { work, frame, shapes, kind, source } = options;
  const rects = shapes.map((shape) => rectFromFrame(frame, source, shape.aspect));
  const images = [
    await overview(work, rects[0], kind),
    ...(await Promise.all(rects.map((rect) => preview(work, rect, kind)))),
  ];

  const ask = (model: string) =>
    askGemini<Review>({
      prompt: reviewPrompt({ shapes, kind, source }),
      images,
      model,
      schema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
      parse: (value) => {
        if (typeof value !== "object" || value === null) return null;
        const raw = value as Record<string, unknown>;
        if (raw.verdict !== "good" && raw.verdict !== "fix") return null;
        return {
          verdict: raw.verdict,
          notes: typeof raw.notes === "string" ? raw.notes : "",
          rect: raw.verdict === "fix" ? parseBox(raw.box_2d) : null,
        };
      },
    });

  const model = reviewModel();
  let result = await ask(model);
  // A 4xx other than rate limiting means the review model itself was refused
  // (unknown name, no access). Fall back to the default model for this and
  // every later poster rather than leaving them all unreviewed.
  if (
    !result.ok &&
    model !== defaultModel() &&
    /returned 4(?!29)\d\d/.test(result.error)
  ) {
    console.warn(`crop review: model "${model}" refused, using ${defaultModel()}: ${result.error}`);
    reviewModelRefused = true;
    result = await ask(defaultModel());
  }
  if (!result.ok) {
    console.warn(`crop review (${options.sourceName}): ${result.error}`);
    return null;
  }
  return result.value;
}

// ─── The whole thing ────────────────────────────────────────────────────────

export async function aiCropFor(options: {
  /** Path to the master the print files are cut from. */
  master: string;
  source: { width: number; height: number };
  kind: PosterKind;
  sizes: readonly { id: SizeId; label: string }[];
  aspectOf: (sizeId: SizeId) => number;
  focal: FocalPoint | null;
  sourceName: string;
}): Promise<AiCrop | null> {
  if (!geminiConfigured()) return null;

  const { source, kind, focal, sourceName } = options;
  const shapes = cropShapes(options.sizes, options.aspectOf);
  if (shapes.length === 0) return null;

  try {
    const image = await prepareImage(options.master);

    // 1. Propose, one shape at a time — the batch runner already runs two
    // posters at once, and a burst is the quickest way to a rate limit.
    const proposals: { frame: CropFrame; reason: string }[] = [];
    for (const shape of shapes) {
      const answer = await propose({ image, shape, kind, source, focal, sourceName });
      if (answer) proposals.push(answer);
    }

    // 2. Average. With no proposal at all the geometric crop around the
    // subject stands in — and still goes to review, which may fix it.
    const primary = shapes[0];
    let frame =
      averageFrames(proposals.map((p) => p.frame)) ??
      frameFromRect(
        cropRectFor({
          source,
          targetAspect: primary.aspect,
          subject: focal?.subject,
          anchor: focal?.anchor,
        }),
        source,
        primary.aspect,
      );
    const reason =
      proposals.map((p) => p.reason).find(Boolean) ??
      (proposals.length === 0 ? "Centred on the subject (no AI proposal)." : "");

    // 3. Review, correct, review again.
    const work = await workImage(options.master);
    let status: CropReviewStatus = "unreviewed";
    let notes = "The reviewer could not be reached.";
    let rounds = 0;

    for (let round = 1; round <= MAX_REVIEW_ROUNDS; round++) {
      const verdict = await review({ work, frame, shapes, kind, source, sourceName });
      if (!verdict) {
        // A correction already applied but never re-checked is not approved.
        status = "unreviewed";
        notes = rounds > 0 ? `Corrected, but the re-check failed. ${notes}` : notes;
        break;
      }
      rounds = round;
      notes = verdict.notes;

      if (verdict.verdict === "good") {
        status = round === 1 ? "approved" : "corrected";
        break;
      }
      if (!verdict.rect) {
        // Rejected with nothing better offered: keep the crop, ask a human.
        status = "flagged";
        break;
      }
      frame = frameFromRect(
        conformToAspect(verdict.rect, primary.aspect, source),
        source,
        primary.aspect,
      );
      // The last round's fix is applied but has no round left to verify it.
      if (round === MAX_REVIEW_ROUNDS) status = "flagged";
    }

    return { frame, reason, review: { status, rounds, notes }, at: Date.now() };
  } catch (cause) {
    console.warn(
      `ai crop (${sourceName}) threw: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return null;
  }
}
