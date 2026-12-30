import assert from "node:assert/strict";
import { test } from "node:test";

import { FIT, fitZoom, MAX_ZOOM, panBy, place, zoomTo } from "../src/lib/image/viewport.ts";

const image = { width: 3600, height: 5400 };
const box = { width: 800, height: 600, dpr: 1.5 };
const near = (a: number, b: number, by = 1) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);

test("fit shows the whole picture, centred, and never enlarges a small one", () => {
  const at = place(FIT, image, box);
  near(at.height, 600);
  near(at.left, (800 - 400) / 2);
  assert.equal(at.top, 0);
  assert.equal(fitZoom({ width: 100, height: 100 }, box), 1);
});

test("100% is one image pixel to one screen pixel on a scaled display", () => {
  const at = place(zoomTo(FIT, image, box, 1), image, box);
  assert.equal(at.width * box.dpr, image.width);
  assert.ok(Math.abs(at.left * box.dpr - Math.round(at.left * box.dpr)) < 1e-9);
});

test("zooming keeps the point under the cursor in place", () => {
  const cursor = { x: 420, y: 250 };
  const under = (view: typeof FIT) => {
    const at = place(view, image, box);
    return [(cursor.x - at.left) / at.width, (cursor.y - at.top) / at.height];
  };
  const one = zoomTo(FIT, image, box, 1, cursor);
  const two = zoomTo(one, image, box, 2.5, cursor);
  for (const view of [one, two]) {
    under(view).forEach((value, axis) => near(value, under(FIT)[axis], 0.001));
  }
});

test("zoom stops at the limit, and at or below fit it follows the window again", () => {
  assert.equal(zoomTo(FIT, image, box, 99).zoom, MAX_ZOOM);
  assert.deepEqual(zoomTo(zoomTo(FIT, image, box, 1), image, box, 0.01), FIT);
});

test("a drag stops at the edges and comes straight back", () => {
  const start = zoomTo(FIT, image, box, 1);
  const edge = panBy(start, image, box, 1e6, 1e6);
  const at = place(edge, image, box);
  assert.deepEqual([at.left, at.top], [0, 0]);
  near(place(panBy(edge, image, box, -50, -50), image, box).left, -50);
  assert.equal(panBy(FIT, image, box, 40, 40), FIT);
});
