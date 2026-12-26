import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";

import { findCrop, reshapeCrop } from "@/lib/image/find-crop";

/** Blobs at fixed pseudo-random places: detail everywhere, nothing repeating. */
function artwork(width: number, height: number): Promise<Buffer> {
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const dots = Array.from({ length: 160 }, () => {
    const [x, y, r, c] = [next() * width, next() * height, (0.01 + next() * 0.06) * width, next()];
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="hsl(${c * 360},70%,${20 + next() * 60}%)"/>`;
  });
  return sharp(Buffer.from(`<svg width="${width}" height="${height}">${dots.join("")}</svg>`))
    .flatten({ background: "#223" })
    .png()
    .toBuffer();
}

for (const [name, size, cut] of [
  ["full width, off centre", [1800, 2700], { left: 0, top: 96, width: 1800, height: 2546 }],
  ["zoomed in", [1800, 2700], { left: 210, top: 330, width: 1414, height: 2000 }],
  ["landscape", [2700, 1800], { left: 120, top: 0, width: 2546, height: 1800 }],
] as const) {
  test(`findCrop gets back a crop that is ${name}`, async () => {
    const original = await artwork(size[0], size[1]);
    const print = await sharp(original).extract(cut).resize(Math.round(cut.width * 0.8)).toBuffer();
    const found = await findCrop(original, print);
    assert.ok(found.match > 0.99, `match ${found.match}`);
    const near = (got: number, want: number) =>
      assert.ok(Math.abs(got - want) <= 5, `got ${got}, want ${want}`);
    near(found.x * size[0], cut.left);
    near(found.y * size[1], cut.top);
    near(found.width * size[0], cut.width);
    near(found.height * size[1], cut.height);
  });
}

test("findCrop does not claim a different picture fits", async () => {
  const print = await sharp(await artwork(1800, 2700)).flop().toBuffer();
  assert.ok((await findCrop(await artwork(1800, 2700), print)).match < 0.9);
});

test("reshapeCrop keeps the width, and stays inside the original", () => {
  const source = { width: 1000, height: 1500 };
  const taller = reshapeCrop({ x: 0, y: 0.02, width: 1, height: 0.96 }, source, 0.6757);
  assert.deepEqual(taller, { left: 0, top: 10, width: 1000, height: 1480 });
  const capped = reshapeCrop({ x: 0, y: 0, width: 1, height: 1 }, source, 0.5);
  assert.deepEqual(capped, { left: 125, top: 0, width: 750, height: 1500 });
});
