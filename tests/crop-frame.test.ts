import assert from "node:assert/strict";
import { test } from "node:test";

import { cropShapes, parseBox } from "../src/lib/gemini/crop-ai.ts";
import {
  averageFrames,
  conformToAspect,
  frameContaining,
  frameFromRect,
  isValidRect,
  MIN_FRAME_SCALE,
  rectFromFrame,
} from "../src/lib/image/crop-rect.ts";
import { resolveCrop, type CropJob } from "../src/lib/print/crop-plan.ts";
import {
  aspectFor,
  cropAspectFor,
  printDpi,
  printSize,
  sizesFor,
  targetPixels,
} from "../src/lib/print/sizes.ts";
import {
  driveFiled,
  pinDriveHashes,
  type PosterJob,
  type RenderedAsset,
} from "../src/lib/print/types.ts";

const PORTRAIT = { width: 3000, height: 4500 };

function pixelAspect(
  rect: { width: number; height: number },
  source: { width: number; height: number },
) {
  return (rect.width * source.width) / (rect.height * source.height);
}

// ─── 13×19 prints at 12.5 × 18.5 ────────────────────────────────────────────

test("13x19 is cut to 12.5 x 18.5 inches at 250dpi", () => {
  assert.deepEqual(targetPixels("13x19", "portrait"), { width: 3125, height: 4625 });
  assert.equal(printDpi("13x19"), 250);
  assert.ok(Math.abs(aspectFor("13x19") - 12.5 / 18.5) < 1e-9);
  // Still sold under the variant name every existing product uses.
  assert.equal(printSize("13x19").label, '13" × 19"');
});

test("A-series sizes are unchanged", () => {
  assert.deepEqual(targetPixels("A3", "portrait"), { width: 3508, height: 4961 });
  assert.deepEqual(targetPixels("A4", "portrait"), { width: 2480, height: 3508 });
  assert.deepEqual(targetPixels("A5", "portrait"), { width: 1748, height: 2480 });
});

// ─── Frames ─────────────────────────────────────────────────────────────────

test("a frame cuts a rect of exactly the size's shape, inside the image", () => {
  for (const sizeId of ["A3", "13x19"] as const) {
    const aspect = cropAspectFor(sizeId, "normal", "portrait");
    for (const frame of [
      { cx: 0.5, cy: 0.5, scale: 1 },
      { cx: 0.1, cy: 0.9, scale: 0.8 },
      { cx: 0.95, cy: 0.05, scale: 0.6 },
    ]) {
      const rect = rectFromFrame(frame, PORTRAIT, aspect);
      assert.ok(isValidRect(rect), JSON.stringify(rect));
      assert.ok(Math.abs(pixelAspect(rect, PORTRAIT) - aspect) < 1e-6);
    }
  }
});

test("frameFromRect inverts rectFromFrame where the rect is not pinned", () => {
  const aspect = cropAspectFor("A4", "normal", "portrait");
  const frame = { cx: 0.45, cy: 0.52, scale: 0.75 };
  const back = frameFromRect(rectFromFrame(frame, PORTRAIT, aspect), PORTRAIT, aspect);
  assert.ok(Math.abs(back.cx - frame.cx) < 1e-9);
  assert.ok(Math.abs(back.cy - frame.cy) < 1e-9);
  assert.ok(Math.abs(back.scale - frame.scale) < 1e-9);
});

test("zoom never goes below the floor", () => {
  const aspect = cropAspectFor("A3", "normal", "portrait");
  const rect = rectFromFrame({ cx: 0.5, cy: 0.5, scale: 0.1 }, PORTRAIT, aspect);
  const full = rectFromFrame({ cx: 0.5, cy: 0.5, scale: 1 }, PORTRAIT, aspect);
  assert.ok(Math.abs(rect.height / full.height - MIN_FRAME_SCALE) < 1e-9);
});

test("averaging frames takes the mean of centre and zoom", () => {
  const avg = averageFrames([
    { cx: 0.4, cy: 0.5, scale: 1 },
    { cx: 0.6, cy: 0.7, scale: 0.8 },
  ]);
  assert.deepEqual(
    avg && { cx: +avg.cx.toFixed(6), cy: +avg.cy.toFixed(6), scale: +avg.scale.toFixed(6) },
    { cx: 0.5, cy: 0.6, scale: 0.9 },
  );
  assert.equal(averageFrames([]), null);
});

test("conformToAspect returns an exact-aspect rect inside the image", () => {
  const aspect = cropAspectFor("13x19", "normal", "portrait");
  const rect = conformToAspect({ x: 0.8, y: 0.1, width: 0.3, height: 0.5 }, aspect, PORTRAIT);
  assert.ok(isValidRect(rect));
  assert.ok(Math.abs(pixelAspect(rect, PORTRAIT) - aspect) < 1e-6);
});

// ─── Which crop wins ────────────────────────────────────────────────────────

function cropJob(overrides: Partial<CropJob> = {}): CropJob {
  return {
    kind: "normal",
    probe: { width: PORTRAIT.width, height: PORTRAIT.height } as PosterJob["probe"],
    focal: null,
    cropOverrides: {},
    cropFrame: null,
    aiCrop: null,
    ...overrides,
  };
}

const AI = {
  // Chosen so no size's window is pinned against an edge.
  frame: { cx: 0.5, cy: 0.45, scale: 0.8 },
  reason: "",
  review: { status: "approved" as const, rounds: 1, notes: "" },
  at: 0,
};

test("every linked size follows the shared frame", () => {
  const job = cropJob({ aiCrop: AI });
  for (const size of sizesFor("normal")) {
    const { rect, source } = resolveCrop(job, size.id, PORTRAIT);
    assert.equal(source, "ai");
    const frame = frameFromRect(rect, PORTRAIT, cropAspectFor(size.id, "normal", "portrait"));
    assert.ok(Math.abs(frame.cy - 0.45) < 1e-9, size.id);
    assert.ok(Math.abs(frame.scale - 0.8) < 1e-9, size.id);
  }
});

test("human frame beats AI; an unlinked size beats both", () => {
  const own = { x: 0, y: 0, width: 0.5, height: 0.5 };
  const job = cropJob({
    aiCrop: AI,
    cropFrame: { cx: 0.5, cy: 0.5, scale: 1 },
    cropOverrides: { A4: own },
  });
  assert.equal(resolveCrop(job, "A3", PORTRAIT).source, "manual");
  assert.equal(resolveCrop(job, "13x19", PORTRAIT).source, "manual");
  assert.deepEqual(resolveCrop(job, "A4", PORTRAIT), { rect: own, source: "unlinked" });
});

test("with nothing chosen the crop is the geometric one", () => {
  assert.equal(resolveCrop(cropJob(), "A3", PORTRAIT).source, "auto");
});

// ─── The model's replies ────────────────────────────────────────────────────

test("parseBox reads Gemini's y-first 0-1000 box", () => {
  assert.deepEqual(parseBox([100, 200, 900, 800]), { x: 0.2, y: 0.1, width: 0.6, height: 0.8 });
  assert.equal(parseBox([0, 0, 5, 5]), null);
  assert.equal(parseBox("nope"), null);
});

test("sizes that share a shape are asked about once, most-used shape first", () => {
  const shapes = cropShapes(sizesFor("normal"), (id) => cropAspectFor(id, "normal", "portrait"));
  assert.equal(shapes.length, 2);
  assert.deepEqual(shapes[0].sizeIds, ["A5", "A4", "A3"]);
  assert.deepEqual(shapes[1].sizeIds, ["13x19"]);
});

// ─── Drive staleness ────────────────────────────────────────────────────────

function asset(sha256: string): RenderedAsset {
  return {
    sizeId: "A3",
    panel: null,
    relPath: "sizes/A3.jpg",
    width: 1,
    height: 1,
    bytes: 1,
    dpi: 300,
    lowRes: false,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    sha256,
  };
}

test("a re-cropped print file makes the poster unfiled until Drive is updated", () => {
  const before = {
    sourceRelPath: "original.jpg",
    assets: [asset("old")],
    drive: { folderId: "f", files: { "original.jpg": "o", "sizes/A3.png": "p" } },
  };
  // Filed before hashes existed: counts as current.
  assert.equal(driveFiled(before), true);

  // Re-render: pin the old hash, then swap in the new asset.
  const pinned = pinDriveHashes(before);
  const after = { ...before, drive: pinned, assets: [asset("new")] };
  assert.equal(driveFiled(after), false);

  // Once the new file is uploaded and its hash recorded, filed again.
  const updated = {
    ...after,
    drive: { ...pinned!, hashes: { "sizes/A3.png": "new" } },
  };
  assert.equal(driveFiled(updated), true);
});

// ─── Never cut the subject when there is room ───────────────────────────────

/** Whether `inner` lies within `outer`, allowing float error. */
function contains(
  outer: { x: number; y: number; width: number; height: number },
  inner: { x: number; y: number; width: number; height: number },
) {
  const e = 1e-9;
  return (
    inner.x >= outer.x - e &&
    inner.y >= outer.y - e &&
    inner.x + inner.width <= outer.x + outer.width + e &&
    inner.y + inner.height <= outer.y + outer.height + e
  );
}

test("a zoomed-in frame that clips the subject is widened to keep it", () => {
  // The live Ferrari: the model zoomed to 0.79 and cut both wings, although
  // the full-width crop holds the whole car.
  const source = { width: 3586, height: 5382 };
  const car = { x: 0.15, y: 0.075, width: 0.755, height: 0.84 };
  const zoomed = { cx: 0.419, cy: 0.5, scale: 0.79 };
  for (const sizeId of ["A3", "13x19"] as const) {
    const aspect = cropAspectFor(sizeId, "normal", "portrait");
    assert.equal(contains(rectFromFrame(zoomed, source, aspect), car), false);
    const fixed = frameContaining(zoomed, car, source, aspect);
    assert.ok(contains(rectFromFrame(fixed, source, aspect), car), sizeId);
  }
});

test("a frame that already keeps the subject is left alone", () => {
  const aspect = cropAspectFor("A3", "normal", "portrait");
  const frame = { cx: 0.5, cy: 0.5, scale: 0.9 };
  const small = { x: 0.4, y: 0.4, width: 0.2, height: 0.2 };
  assert.deepEqual(frameContaining(frame, small, PORTRAIT, aspect), frame);
});

test("a subject too big for any crop does not drag the frame around", () => {
  const aspect = cropAspectFor("A3", "normal", "portrait");
  const frame = { cx: 0.5, cy: 0.3, scale: 1 };
  const whole = { x: 0, y: 0, width: 1, height: 1 };
  // Height cannot fit (the window is shorter than the image), so cy stays.
  assert.equal(frameContaining(frame, whole, PORTRAIT, aspect).cy, 0.3);
});

test("parseBox clamps a box that runs past the edge instead of dropping it", () => {
  // Seen live: "as wide as possible" came back with xmax 1189.
  assert.deepEqual(parseBox([0, 0, 1000, 1189]), { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(parseBox([0, 0, 1000, 2000]), null);
});
