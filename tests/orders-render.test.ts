import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";

import { PHOTO_FORMATS, printLayout } from "../src/lib/orders/photo-formats.ts";
import { frameArtwork, renderOrderPhoto, renderPhotoPrint } from "../src/lib/orders/render.ts";

/**
 * These run the real image code on synthetic photos. The two things they guard
 * are the ones that would print someone's photo wrong without any error: a
 * photo turned the wrong way, and the wrong size or panel coming out.
 */

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "studio-orders-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const RED = { r: 220, g: 30, b: 30 };
const BLUE = { r: 30, g: 30, b: 220 };

/** Left half red, right half blue, 400 x 200. */
async function twoHalves(path: string, orientation?: number) {
  let image = sharp({ create: { width: 400, height: 200, channels: 3, background: RED } }).composite([
    {
      input: await sharp({ create: { width: 200, height: 200, channels: 3, background: BLUE } })
        .png()
        .toBuffer(),
      left: 200,
      top: 0,
    },
  ]);
  if (orientation) image = image.withMetadata({ orientation });
  await image.jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toFile(path);
}

async function pixel(path: string, x: number, y: number) {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return { r: data[at], g: data[at + 1], b: data[at + 2] };
}

const isRed = (p: { r: number; b: number }) => p.r > 150 && p.b < 100;
const isBlue = (p: { r: number; b: number }) => p.b > 150 && p.r < 100;

test("a photo is turned the way it displays, once", async () => {
  // Stored landscape with EXIF "rotate 90 clockwise to view": shown portrait,
  // so the stored left half (red) is the TOP and the right half (blue) the BOTTOM.
  const source = join(dir, "exif.jpg");
  await twoHalves(source, 6);

  const framed = join(dir, "exif-framed.png");
  const result = await frameArtwork({
    sourcePath: source,
    croppedPath: join(dir, "exif-cropped.png"),
    framedPath: framed,
    sizeId: "A4",
    kind: "poster",
  });

  assert.ok(result.framedSize.height > result.framedSize.width, "still portrait");
  const meta = await sharp(framed).metadata();
  assert.equal(meta.width, result.framedSize.width);
  assert.equal(meta.height, result.framedSize.height);

  assert.ok(isRed(await pixel(framed, 5, 2)), "top should be red");
  assert.ok(isBlue(await pixel(framed, 5, meta.height! - 3)), "bottom should be blue");
});

test("a crop note rotates first, then crops the rotated picture", async () => {
  // 400x200, red left / blue right. Rotated 90 clockwise it is 200x400 with red
  // on top. The note keeps the top half, so everything left must be red.
  const source = join(dir, "note.jpg");
  await twoHalves(source);

  const framed = join(dir, "note-framed.png");
  const result = await frameArtwork({
    sourcePath: source,
    croppedPath: join(dir, "note-cropped.png"),
    framedPath: framed,
    sizeId: "A4",
    kind: "poster",
    crop: "rotate 90° clockwise, then crop from left 0%, top 0%, width 100%, height 50%",
  });

  const meta = await sharp(framed).metadata();
  assert.ok(meta.width! <= 200 && meta.height! <= 200, "cut from the top 200x200");
  for (const [x, y] of [
    [2, 2],
    [meta.width! - 3, 2],
    [2, meta.height! - 3],
    [meta.width! - 3, meta.height! - 3],
  ]) {
    assert.ok(isRed(await pixel(framed, x, y)), `corner ${x},${y} should be red`);
  }
  // A square cut into an A4 is trimmed, which is worth saying; but the note itself was read.
  assert.ok(!result.warnings.some((warning) => /could not be read/i.test(warning)));
});

test("a note that cannot be read is said so, and the centre is used", async () => {
  const source = join(dir, "badnote.jpg");
  await twoHalves(source);

  const result = await frameArtwork({
    sourcePath: source,
    croppedPath: join(dir, "badnote-cropped.png"),
    framedPath: join(dir, "badnote-framed.png"),
    sizeId: "A4",
    kind: "poster",
    crop: "make it pretty",
  });

  assert.ok(result.warnings.some((warning) => /crop note could not be read/i.test(warning)));
});

test("a split is cut to three portrait panels' worth of shape", async () => {
  const source = join(dir, "wide.jpg");
  await sharp({ create: { width: 1200, height: 700, channels: 3, background: RED } })
    .jpeg()
    .toFile(source);

  const framed = join(dir, "wide-framed.png");
  const result = await frameArtwork({
    sourcePath: source,
    croppedPath: join(dir, "wide-cropped.png"),
    framedPath: framed,
    sizeId: "A4",
    kind: "split",
  });

  // A4 panel is 2480 x 3508; three across is 7440 x 3508.
  assert.deepEqual(result.sheet, { width: 2480, height: 3508 });
  assert.deepEqual(result.target, { width: 7440, height: 3508 });
  const aspect = result.framedSize.width / result.framedSize.height;
  assert.ok(Math.abs(aspect - 7440 / 3508) < 0.01);
});

test("a poster comes out at the size bought, and only that size", async () => {
  // Noise is sharp at every scale, so the planner keeps it as it is and the
  // test stays quick instead of running the upscaling model.
  const source = join(dir, "poster.jpg");
  await sharp({
    create: {
      width: 1800,
      height: 2560,
      channels: 3,
      background: 128,
      noise: { type: "gaussian", mean: 128, sigma: 40 },
    },
  })
    .jpeg({ quality: 95 })
    .toFile(source);

  const outDir = join(dir, "poster-out");
  const result = await renderOrderPhoto({
    sourcePath: source,
    workDir: join(dir, "poster-work"),
    outDir,
    sizeId: "A5",
    kind: "poster",
    label: "test poster",
  });

  assert.deepEqual(
    result.files.map((file) => file.name),
    ["A5.png"],
  );
  const meta = await sharp(result.files[0].path).metadata();
  assert.equal(meta.width, 1748);
  assert.equal(meta.height, 2480);
  assert.equal(meta.density, 300, "tagged with its real print density");
  assert.equal(result.upscaled, false);
});

test("a split comes out as three panels of the size bought, side by side", async () => {
  // Left third red, middle noise-free grey, right third blue: each panel must
  // carry its own third of the picture.
  const source = join(dir, "split.png");
  const third = 2500;
  await sharp({
    create: {
      width: third,
      height: 3600,
      channels: 3,
      background: 128,
      noise: { type: "gaussian", mean: 128, sigma: 40 },
    },
  })
    .png({ compressionLevel: 1 })
    .toFile(join(dir, "left.png"));
  await sharp({ create: { width: third, height: 3600, channels: 3, background: RED } })
    .png({ compressionLevel: 1 })
    .toFile(join(dir, "mid.png"));
  await sharp({ create: { width: third, height: 3600, channels: 3, background: BLUE } })
    .png({ compressionLevel: 1 })
    .toFile(join(dir, "right.png"));
  await sharp({ create: { width: third * 3, height: 3600, channels: 3, background: RED } })
    .composite([
      { input: join(dir, "left.png"), left: 0, top: 0 },
      { input: join(dir, "mid.png"), left: third, top: 0 },
      { input: join(dir, "right.png"), left: third * 2, top: 0 },
    ])
    .png({ compressionLevel: 1 })
    .toFile(source);

  const result = await renderOrderPhoto({
    sourcePath: source,
    workDir: join(dir, "split-work"),
    outDir: join(dir, "split-out"),
    sizeId: "A4",
    kind: "split",
    label: "test split",
  });

  assert.deepEqual(
    result.files.map((file) => file.name),
    ["A4-p1.png", "A4-p2.png", "A4-p3.png"],
  );
  for (const file of result.files) {
    const meta = await sharp(file.path).metadata();
    assert.equal(meta.width, 2480);
    assert.equal(meta.height, 3508);
    assert.equal(meta.density, 300);
  }
  assert.ok(isRed(await pixel(result.files[1].path, 1240, 1750)), "middle panel is the red third");
  assert.ok(isBlue(await pixel(result.files[2].path, 1240, 1750)), "last panel is the blue third");
});

/** A photo-like picture: random texture, so many pixels to a grain. */
async function texture(path: string, width: number, height: number, pixels: number) {
  const grain = { width: Math.ceil(width / pixels), height: Math.ceil(height / pixels) };
  const noise = Buffer.alloc(grain.width * grain.height * 3);
  let seed = 11;
  for (let i = 0; i < noise.length; i++) {
    seed = (seed * 16807) % 2147483647;
    noise[i] = 40 + (seed % 170);
  }
  await sharp(noise, { raw: { ...grain, channels: 3 } })
    .resize(width, height, { kernel: "cubic", fit: "fill" })
    .png()
    .toFile(path);
}

test("a small retro or mini photo is only enlarged: shrunk back, it is the same photo", async () => {
  const format = PHOTO_FORMATS["retro-a6"];
  const { window } = printLayout(format);
  // 195 dpi where the print wants 250, which used to send it through the model.
  const size = { width: Math.round(window.width * 0.65), height: Math.round(window.height * 0.65) };
  const source = join(dir, "small.png");
  await texture(source, size.width, size.height, 10);
  const outPath = join(dir, "small-print.png");
  await renderPhotoPrint({ sourcePath: source, workDir: join(dir, "small-work"), outPath, format, label: "test" });

  const back = await sharp(
    await sharp(outPath)
      .extract({ left: window.x, top: window.y, width: window.width, height: window.height })
      .png()
      .toBuffer(),
  )
    .resize(size.width, size.height, { kernel: "lanczos3", fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer();
  const before = await sharp(source).raw().toBuffer();
  let off = 0;
  for (let i = 0; i < before.length; i++) off += Math.abs(before[i] - back[i]);
  // The light print sharpening is all that is left of the difference.
  assert.ok(off / before.length < 6, `off by ${(off / before.length).toFixed(1)} levels`);
});

test("a photo with the pixels is left alone even when it is blurred", async () => {
  const source = join(dir, "blurred.png");
  const fine = join(dir, "fine.png");
  await texture(fine, 750, 1060, 1);
  await sharp(fine).resize(3000, 4240, { kernel: "cubic" }).png().toFile(source);
  const result = await renderOrderPhoto({
    sourcePath: source,
    workDir: join(dir, "blurred-work"),
    outDir: join(dir, "blurred-out"),
    sizeId: "A4",
    kind: "poster",
    label: "test",
  });
  assert.equal(result.upscaled, false);
  assert.ok(result.warnings.some((w) => /enlarged before upload/.test(w)), result.warnings.join(" "));
});
