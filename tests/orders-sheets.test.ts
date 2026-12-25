import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateSync } from "node:zlib";
import sharp from "sharp";

import { orderItems, type ShopifyLine, type ShopifyOrder } from "../src/lib/orders/extract.ts";
import {
  PHOTO_FORMAT_IDS,
  PHOTO_FORMATS,
  photoFormatFor,
  printLayout,
  SHEET_PIXELS,
  setSize,
} from "../src/lib/orders/photo-formats.ts";
import { PAPERS, PIECE_IDS, PIECES, type PieceId } from "../src/lib/orders/pieces.ts";
import { collectPrints } from "../src/lib/orders/pool-plan.ts";
import { renderPhotoPrint } from "../src/lib/orders/render.ts";
import { drawSheet, sheetOverlay } from "../src/lib/orders/sheet-draw.ts";
import {
  cutMarks,
  labelRect,
  labelSize,
  labelText,
  packRows,
  paperMargin,
  planSheets,
  roomLeft,
  rowSpec,
  rowsFit,
  safeMarginPixels,
  sheetCapacity,
  sheetPieces,
  type Rect,
  type Sheet,
} from "../src/lib/orders/sheet-layout.ts";
import { createPdf, readPng } from "../src/lib/orders/pdf.ts";
import { pageTitle, pdfFile } from "../src/lib/orders/sheets.ts";
import { itemFolderName } from "../src/lib/orders/process.ts";
import type { StudioOrder } from "../src/lib/orders/types.ts";

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/* ------------------------------------------------------------------- formats */

test("the print type is told from the product and the size picked", () => {
  assert.equal(photoFormatFor("retro-prints", '3.5" × 4.2"'), "retro-35x42");
  assert.equal(photoFormatFor("retro-prints", "A6"), "retro-a6");
  assert.equal(photoFormatFor("retro-prints", "a6"), "retro-a6");
  assert.equal(photoFormatFor("mini-pocket-prints-pack-of-5", undefined), "mini");
  assert.equal(photoFormatFor("mini-pocket-prints-pack-of-5", "Set of 5"), "mini");
  assert.equal(photoFormatFor("retro-prints", "A4"), null);
  assert.equal(photoFormatFor("retro-prints", ""), null);
  assert.equal(photoFormatFor("custom-poster", "A6"), null);
});

test("set sizes are read from the Quantity option", () => {
  assert.equal(setSize("Set of 5"), 5);
  assert.equal(setSize("Set of 10"), 10);
  assert.equal(setSize("Pack"), null);
  assert.equal(setSize(undefined), null);
});

test("prints come out at true size at 300 dpi", () => {
  assert.deepEqual(printLayout(PHOTO_FORMATS.mini).paper, { width: 750, height: 1050 });
  assert.deepEqual(printLayout(PHOTO_FORMATS["retro-35x42"]).paper, { width: 1050, height: 1260 });
  assert.deepEqual(printLayout(PHOTO_FORMATS["retro-a6"]).paper, { width: 1240, height: 1748 });
  assert.deepEqual(SHEET_PIXELS, { width: 3450, height: 5250 });
});

test("the photo window is what the border leaves, measured as the storefront does", () => {
  // Square window on the 3.5 x 4.2 retro print: 81.2 mm each way.
  const retro = printLayout(PHOTO_FORMATS["retro-35x42"]);
  assert.ok(Math.abs(retro.windowMm.width - 81.2) < 0.1);
  assert.ok(Math.abs(retro.windowMm.height - 81.2) < 0.1);

  // A6 is not square: about 95.9 x 117.9 mm.
  const a6 = printLayout(PHOTO_FORMATS["retro-a6"]);
  assert.ok(Math.abs(a6.windowMm.width - 95.9) < 0.1);
  assert.ok(Math.abs(a6.windowMm.height - 117.9) < 0.2);

  // Mini: 3 mm borders at the sides and top, 14 mm at the bottom.
  const mini = printLayout(PHOTO_FORMATS.mini);
  assert.ok(Math.abs(mini.windowMm.width - 57.5) < 0.01);
  assert.ok(Math.abs(mini.windowMm.height - 71.9) < 0.01);

  for (const id of PHOTO_FORMAT_IDS) {
    const { paper, window } = printLayout(PHOTO_FORMATS[id]);
    assert.ok(window.x > 0 && window.y > 0);
    assert.ok(window.x + window.width < paper.width);
    assert.ok(window.y + window.height < paper.height);
  }
});

/* ------------------------------------------------------------------- pieces */

const MM = 300 / 25.4;
const mm = (pixels: number) => pixels / MM;

test("posters keep their full artwork, with the white border outside it", () => {
  for (const [id, width, height, border] of [
    ["A5", 148, 210, 3],
    ["A4", 210, 297, 4],
    ["A3", 297, 420, 6],
  ] as const) {
    const piece = PIECES[id];
    assert.ok(Math.abs(mm(piece.art.width) - width) < 0.1, `${id} width`);
    assert.ok(Math.abs(mm(piece.art.height) - height) < 0.1, `${id} height`);
    assert.ok(Math.abs(mm(piece.border) - border) < 0.1, `${id} border`);
    // Matches the 13 × 19, whose border is 2% of its artwork.
    assert.ok(Math.abs(piece.border / piece.art.width - 0.02) < 0.0015, `${id} proportion`);
    // Split panels are sold without a border, and so is a poster on request.
    for (const form of ["panel", "borderless"] as const) {
      assert.equal(PIECES[`${id}-${form}`].border, 0);
      assert.deepEqual(PIECES[`${id}-${form}`].art, piece.art);
    }
  }
  assert.deepEqual(PIECES["13x19"].art, { width: 3750, height: 5550 });
  assert.equal(PIECES["13x19"].border, 0);
});

test("only retro and mini prints go on 12 × 18; every poster goes on 13 × 19", () => {
  for (const id of PIECE_IDS) {
    const photo = id === "mini" || id.startsWith("retro");
    assert.equal(PIECES[id].paper, photo ? "12x18" : "13x19", id);
  }
});

test("a sheet of one kind holds what was promised", () => {
  const promised: Partial<Record<PieceId, number>> = {
    mini: 18,
    "retro-35x42": 12,
    "retro-a6": 4,
    A5: 4,
    A4: 2,
    A3: 1,
    "13x19": 1,
    "A4-panel": 2,
    "A3-panel": 1,
    "A5-borderless": 4,
    "A4-borderless": 2,
    "A3-borderless": 1,
    "13x19-borderless": 1,
  };
  for (const [id, count] of Object.entries(promised)) {
    assert.equal(sheetCapacity(id as PieceId), count, id);
  }
  assert.equal(rowSpec("mini").turned, true);
  assert.equal(rowSpec("A4").turned, true);
  assert.equal(rowSpec("A5").turned, false);
});

test("the margin can be set from the environment, nonsense is ignored, and posters have none", () => {
  const saved = process.env.ORDERS_SHEET_MARGIN_IN;
  try {
    delete process.env.ORDERS_SHEET_MARGIN_IN;
    assert.equal(safeMarginPixels(), 60);
    process.env.ORDERS_SHEET_MARGIN_IN = "0.25";
    assert.equal(paperMargin("12x18"), 75);
    assert.equal(paperMargin("13x19"), 0);
    process.env.ORDERS_SHEET_MARGIN_IN = "0";
    assert.equal(sheetCapacity("mini"), 21);
    assert.equal(sheetCapacity("retro-a6"), 6);
    for (const bad of ["abc", "-1", "5", ""]) {
      process.env.ORDERS_SHEET_MARGIN_IN = bad;
      assert.equal(safeMarginPixels(), 60, `"${bad}" should be ignored`);
    }
  } finally {
    if (saved === undefined) delete process.env.ORDERS_SHEET_MARGIN_IN;
    else process.env.ORDERS_SHEET_MARGIN_IN = saved;
  }
});

/* ------------------------------------------------------------------- layout */

type Entry = { piece: PieceId; label: string };

function prints(spec: Partial<Record<PieceId, number>>): Entry[] {
  return Object.entries(spec).flatMap(([piece, count]) =>
    Array.from({ length: count }, () => ({
      piece: piece as PieceId,
      // The longest label expected, so a clash shows here.
      label: piece.endsWith("-panel") ? "#100234 2/3" : "#100234",
    })),
  );
}

/** The rules every sheet has to keep, whatever is on it. */
function checkSheet(sheet: Sheet<Entry>, what: string) {
  const { width, height } = PAPERS[sheet.paper].pixels;
  const m = paperMargin(sheet.paper);
  const inside = (r: Rect) =>
    r.x >= m && r.y >= m && r.x + r.width <= width - m && r.y + r.height <= height - m;

  const placed = sheetPieces(sheet);
  const cells = placed.map(({ cell }) => cell);
  cells.forEach((cell, i) => {
    assert.ok(inside(cell), `${what}: a piece is outside the printable area`);
    cells.slice(i + 1).forEach((other) => assert.ok(!overlaps(cell, other), `${what}: pieces overlap`));
  });

  const labels = placed
    .filter(({ piece }) => !PIECES[piece].fullSheet)
    .map(({ entry, cell }) => labelRect(sheet.paper, cell, labelText(entry.label)));
  labels.forEach((label, i) => {
    assert.ok(inside(label), `${what}: an order number is outside the printable area`);
    for (const cell of cells) assert.ok(!overlaps(label, cell), `${what}: an order number is on a piece`);
    labels.slice(i + 1).forEach((other) => assert.ok(!overlaps(label, other), `${what}: order numbers overlap`));
  });

  const touching = sheet.rows.some((row) => row.touching);
  for (const mark of cutMarks(sheet)) {
    assert.ok(inside(mark), `${what}: a cut mark is outside the printable area`);
    for (const label of labels) assert.ok(!overlaps(mark, label), `${what}: a cut mark runs through a number`);
    if (cells.some((cell) => overlaps(mark, cell))) {
      // Only a boundary between touching rows may sit on a piece, which hides it.
      assert.ok(sheet.paper === "12x18" && touching && mark.height === 2, `${what}: a cut mark is on a piece`);
    }
  }

  // Every piece that is cut out can be: a mark shows for each of its four edges.
  for (const row of sheet.rows) {
    if (PIECES[row.spec.piece].fullSheet) continue;
    const seen = cutMarks(sheet).filter((mark) => mark.width > 0);
    for (const { cell } of row.placed) {
      for (const x of [cell.x - 2, cell.x + cell.width]) {
        // All the way down the piece: it has to survive cutting the rows apart.
        assert.ok(
          seen.some(
            (mark) =>
              mark.x === x && mark.y <= cell.y && mark.y + mark.height >= cell.y + cell.height,
          ),
          `${what}: no mark for a side cut`,
        );
      }
      for (const y of [cell.y, cell.y + cell.height]) {
        assert.ok(
          seen.some((mark) => mark.height === 2 && Math.abs(mark.y - y) <= 2),
          `${what}: no mark for a top or bottom cut`,
        );
      }
    }
  }
}

test("every mix of prints keeps the rules and loses nothing", () => {
  const mixes: Partial<Record<PieceId, number>>[] = [];
  for (const a6 of [0, 1, 2, 5]) {
    for (const retro of [0, 1, 3, 10, 13]) {
      for (const mini of [0, 1, 9, 20]) mixes.push({ "retro-a6": a6, "retro-35x42": retro, mini });
    }
  }
  for (const A5 of [0, 1, 3, 4]) {
    for (const A4 of [0, 1, 2]) {
      for (const panel of [0, 3]) mixes.push({ A5, A4, A3: 1, "A4-panel": panel, "13x19": 1 });
    }
  }
  mixes.push({ "A3-panel": 3, "13x19-panel": 3, "A5-panel": 3, A5: 1 });

  for (const mix of mixes) {
    const input = prints(mix);
    const sheets = planSheets(input);
    sheets.forEach((sheet) => checkSheet(sheet, JSON.stringify(mix)));

    const out = sheets.flatMap((sheet) => sheetPieces(sheet).map(({ entry }) => entry));
    assert.equal(out.length, input.length, "a print was lost or doubled");
    assert.equal(new Set(out).size, input.length, "a print was used twice");
  }
});

test("kinds that do not line up are never left without room for their own marks", () => {
  for (const mix of [{ "retro-a6": 2, "retro-35x42": 6, mini: 3 }, { "retro-a6": 4, mini: 6 }]) {
    const [sheet, ...rest] = planSheets(prints(mix));
    assert.equal(rest.length, 0);
    assert.ok(sheet.rows.length > 1);
    for (const row of sheet.rows) assert.ok(row.above >= 20 && row.below >= 20);
  }
});

test("an A4 and two A5 share a sheet, and so do retro and mini", () => {
  assert.equal(planSheets(prints({ A4: 1, A5: 2 })).length, 1);
  assert.equal(planSheets(prints({ "retro-35x42": 6, mini: 9 })).length, 1);
  // Order #1009: 15 A4, six 13 × 19 panels and 10 retro.
  const sheets = planSheets(prints({ A4: 15, "13x19-panel": 6, "retro-35x42": 10 }));
  assert.equal(sheets.filter((sheet) => sheet.paper === "13x19").length, 14);
  assert.equal(sheets.filter((sheet) => sheet.paper === "12x18").length, 1);
});

test("rows go on the fewest sheets they can", () => {
  const specs = (["retro-a6", "retro-35x42", "mini"] as const).map(rowSpec);
  // Taking the tallest that fits each time needs 3 sheets for these 12 rows.
  assert.equal(packRows(specs, [0, 2, 10]).length, 2);

  for (const counts of [[3, 5, 7], [0, 4, 13], [2, 2, 4], [1, 0, 0]]) {
    const sheets = packRows(specs, counts);
    counts.forEach((count, i) =>
      assert.equal(sheets.reduce((sum, sheet) => sum + sheet[i], 0), count),
    );
    for (const sheet of sheets) {
      assert.ok(rowsFit(specs.flatMap((spec, i) => Array(sheet[i]).fill(spec))));
    }
  }
});

test("a very large job is still worked out, and tightly", () => {
  const sheets = planSheets(prints({ mini: 1800, "retro-35x42": 1200, "retro-a6": 400 }));
  assert.equal(sheets.flatMap(sheetPieces).length, 3400);
  assert.ok(sheets.length <= 300, `${sheets.length} sheets`);
});

test("a sheet says what it still has room for", () => {
  const room = (mix: Partial<Record<PieceId, number>>) =>
    Object.fromEntries(roomLeft(planSheets(prints(mix))[0]).map(({ piece, count }) => [piece, count]));
  assert.deepEqual(room({ A4: 1 }), { A5: 2, A4: 1 });
  assert.deepEqual(room({ A4: 2 }), {});
  assert.deepEqual(room({ A5: 3 }), { A5: 1 });
  assert.equal(room({ mini: 1 }).mini, 17);
});

test("a poster with no border shares a sheet, cut at the edge of its artwork", () => {
  const sheets = planSheets(prints({ A4: 1, "A4-borderless": 1 }));
  assert.equal(sheets.length, 1);
  const placed = sheetPieces(sheets[0]);
  const plain = placed.find((entry) => entry.piece === "A4-borderless")!;
  const framed = placed.find((entry) => entry.piece === "A4")!;
  assert.deepEqual(plain.cell, plain.art);
  assert.ok(framed.cell.width > framed.art.width && framed.cell.height > framed.art.height);
  // A mark runs along each side of the artwork itself.
  const marks = cutMarks(sheets[0]);
  assert.ok(marks.some((mark) => Math.abs(mark.x + mark.width - plain.art.x) <= mark.width));
});

test("no sheets for no prints", () => {
  assert.deepEqual(planSheets([]), []);
});

test("a 13 × 19 has no marks and no number, since it is the whole file", () => {
  const [sheet] = planSheets(prints({ "13x19": 1 }));
  assert.deepEqual(cutMarks(sheet), []);
  assert.doesNotMatch(sheetOverlay(sheet), /M\d/);
  assert.deepEqual(sheetPieces(sheet)[0].art, { x: 0, y: 0, width: 3750, height: 5550 });
});

test("a label is drawn from the characters the dot font has", () => {
  assert.equal(labelText("#1012"), "#1012");
  assert.equal(labelText("Order #1012!"), "#1012");
  assert.equal(labelText("#1012 2/3"), "#1012 2/3");
  assert.ok(labelSize("#1012 2/3").length > labelSize("#1012").length);
});

/* --------------------------------------------------------- names and the PDF */

const entry = (piece: PieceId, orderName: string, over: object = {}) => ({
  piece,
  orderId: orderName.slice(1),
  orderName,
  label: orderName,
  title: "Ferrari F1 #37 | F1 Posters",
  file: "x.png",
  ...over,
});

test("a PDF is named for its job and paper, and its page list says whose sheet each is", () => {
  assert.equal(pdfFile(7, "13x19"), "Litwalls job 0007 - 13x19.pdf");
  const sheets = planSheets([
    entry("mini", "#1012"),
    entry("A4", "#1013"),
    entry("A4", "#1014"),
    entry("13x19-panel", "#1009", { panel: 2 }),
    entry("13x19", "#1010"),
  ]);
  assert.deepEqual(sheets.map(pageTitle), [
    "#1012 - 1 × Mini Pocket 2.5″ × 3.5″",
    "#1013, #1014 - 2 × A4",
    "#1010 - Ferrari F1 #37",
    "#1009 - Ferrari F1 #37 (panel 2 of 3)",
  ]);
});

/** Object `id` of a PDF, found the way a reader does: through the table at its end. */
function pdfObject(pdf: Buffer, id: number): Buffer {
  const start = Number(pdf.toString("latin1").match(/startxref\n(\d+)\n%%EOF\n$/)![1]);
  const table = pdf.toString("latin1", start).split("\n");
  assert.equal(table[0], "xref");
  const at = Number(table[2 + id].slice(0, 10));
  assert.ok(pdf.toString("latin1", at, at + 20).startsWith(`${id} 0 obj\n`), `object ${id} is not where the table says`);
  return pdf.subarray(at, pdf.indexOf("endobj", at));
}

test("a PDF page is the whole paper, with the sheet's exact pixels in the middle", async () => {
  // Noise, so any loss at all would show.
  const noise = randomBytes(250 * 370 * 3);
  const png = await sharp(noise, { raw: { width: 250, height: 370, channels: 3 } }).png().toBuffer();
  const path = join(dir, "page.pdf");
  const writer = await createPdf(path, "Test");
  for (const paper of ["13x19", "12x18"] as const) {
    const { inches, pixels } = PAPERS[paper];
    await writer.add({
      png,
      page: inches,
      image: { width: pixels.width / 300, height: pixels.height / 300 },
      title: "#1009 – “é” ″",
    });
  }
  const size = await writer.finish();
  const pdf = await readFile(path);
  assert.equal(pdf.length, size);

  const text = pdf.toString("latin1");
  assert.match(text, /^%PDF-1\.7\n/);
  // 13 × 19 in and 12 × 18 in, in points, and a quarter inch of white all round.
  assert.match(text, /\/MediaBox \[0 0 936 1368\]/);
  assert.match(text, /\/MediaBox \[0 0 864 1296\]/);
  assert.match(text, /q 900 0 0 1332 18 18 cm/);
  assert.match(text, /q 828 0 0 1260 18 18 cm/);
  assert.match(text, /\/PrintScaling \/None/);
  assert.doesNotMatch(text, /DCTDecode/);

  const count = Number(text.match(/xref\n0 (\d+)/)![1]);
  for (let id = 1; id < count; id += 1) pdfObject(pdf, id);

  // The picture as a reader unpacks it: rows of a filter byte and pixels.
  const image = pdfObject(pdf, 6);
  assert.match(image.toString("latin1", 0, 400), /\/Width 250 \/Height 370 .*\/Predictor 15/);
  const from = image.indexOf("stream\n") + 7;
  const length = Number(image.toString("latin1", 0, from).match(/\/Length (\d+)/)![1]);
  const rows = inflateSync(image.subarray(from, from + length));
  assert.equal(rows.length, 370 * (1 + 250 * 3));
  assert.deepEqual(Buffer.concat(readPng(png).data), image.subarray(from, from + length));
});

test("a finished sheet is a lossless picture a PDF can hold as it is", async () => {
  const file = join(dir, "noise.png");
  const { width, height } = PIECES["A5-panel"].art;
  const noise = randomBytes(width * height * 3);
  await sharp(noise, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toFile(file);
  const [sheet] = planSheets(prints({ "A5-panel": 1 }));
  const png = await drawSheet(sheet, () => file);
  assert.deepEqual([readPng(png).width, readPng(png).height], [3750, 5550]);
  const { art } = sheetPieces(sheet)[0];
  const back = await sharp(png)
    .extract({ left: art.x, top: art.y, width: art.width, height: art.height })
    .raw()
    .toBuffer();
  assert.ok(back.equals(noise), "a pixel changed on the way to the sheet");
});

/* ------------------------------------------------------------- order → pool */

function shopifyOrder(lines: ShopifyLine[], id = "1", name = "#1"): ShopifyOrder {
  return { id: `gid://shopify/Order/${id}`, name, createdAt: "2026-12-10T08:00:00Z", cancelledAt: null, tags: [], lines };
}

function setLine(over: {
  handle: string;
  options: { name: string; value: string }[];
  photos: number;
  quantity?: number;
  gift?: boolean;
}): ShopifyLine {
  return {
    id: "gid://shopify/LineItem/9",
    title: over.handle,
    variantTitle: over.options.map((option) => option.value).join(" / "),
    quantity: over.quantity ?? 1,
    product: { handle: over.handle },
    variant: { selectedOptions: over.options },
    customAttributes: [
      ...(over.gift ? [{ key: "_gift", value: "1" }] : []),
      ...Array.from({ length: over.photos }, (_, i) => ({
        key: i === 0 ? "Artwork" : `Artwork ${i + 1}`,
        value: `https://cdn.shopify.com/s/files/p${i + 1}.jpg`,
      })),
    ],
  };
}

test("a retro set becomes a waiting photo set with its print type and set size", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "retro-prints",
        options: [
          { name: "Size", value: "A6" },
          { name: "Quantity", value: "Set of 10" },
        ],
        photos: 7,
      }),
    ]),
  );
  assert.equal(item.kind, "photo-set");
  assert.equal(item.status, "waiting");
  assert.equal(item.format, "retro-a6");
  assert.equal(item.expectedPhotos, 10);
  assert.equal(item.sizeId, null);
  assert.equal(item.photos.length, 7);
});

test("a mini set has no size option and is still recognised", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "mini-pocket-prints-pack-of-5",
        options: [{ name: "Quantity", value: "Set of 5" }],
        photos: 5,
      }),
    ]),
  );
  assert.equal(item.status, "waiting");
  assert.equal(item.format, "mini");
});

test("an unknown retro size fails with a reason", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "retro-prints",
        options: [
          { name: "Size", value: "A2" },
          { name: "Quantity", value: "Set of 5" },
        ],
        photos: 5,
      }),
    ]),
  );
  assert.equal(item.status, "failed");
  assert.match(item.error ?? "", /which print was bought/);
});

test("the free-gift pack is made the same way as a paid set", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "mini-pocket-prints-pack-of-5",
        options: [{ name: "Quantity", value: "Set of 5" }],
        photos: 5,
        gift: true,
      }),
    ]),
  );
  assert.equal(item.status, "waiting");
  assert.equal(item.gift, true);
  assert.equal(item.format, "mini");
  assert.equal(item.photos.length, 5);
});

test("a free gift the customer never added photos to is nothing to chase", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "retro-prints",
        options: [
          { name: "Size", value: '3.5" × 4.2"' },
          { name: "Quantity", value: "Set of 5" },
        ],
        photos: 0,
        gift: true,
      }),
    ]),
  );
  assert.equal(item.status, "done");
  assert.equal(item.error, undefined);
  assert.match(item.warnings[0], /did not add photos/);
});

test("a paid set with no photos still fails", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "retro-prints",
        options: [
          { name: "Size", value: "A6" },
          { name: "Quantity", value: "Set of 5" },
        ],
        photos: 0,
      }),
    ]),
  );
  assert.equal(item.status, "failed");
});

test("the folder of a gift says so", () => {
  const [item] = orderItems(
    shopifyOrder([
      setLine({
        handle: "mini-pocket-prints-pack-of-5",
        options: [{ name: "Quantity", value: "Set of 5" }],
        photos: 5,
        gift: true,
      }),
    ]),
  );
  assert.match(itemFolderName(item, new Set()), /\(free gift\)$/);
});

function pooled(over: {
  id: string;
  name: string;
  createdAt: string;
  format: "mini" | "retro-a6" | "retro-35x42";
  prints: { index: number; copies: number; sheeted?: number }[];
  status?: "pooled" | "done";
}): StudioOrder {
  return {
    id: over.id,
    name: over.name,
    createdAt: over.createdAt,
    status: "partial",
    markedInShopify: false,
    seenAt: 1,
    updatedAt: 1,
    items: [
      {
        lineId: "l",
        title: "Prints",
        handle: "x",
        kind: "photo-set",
        sizeId: null,
        format: over.format,
        sizeLabel: "",
        quantity: 1,
        gift: false,
        photos: [],
        status: over.status ?? "pooled",
        warnings: [],
        files: [],
        prints: over.prints.map((print) => ({
          index: print.index,
          file: `${over.format}/${over.id}-${print.index}.png`,
          copies: print.copies,
          sheeted: print.sheeted ?? 0,
        })),
      },
    ],
  };
}

test("the waiting prints are what is made but not on a sheet, one per copy, oldest order first", () => {
  const orders = [
    pooled({ id: "2", name: "#2", createdAt: "2026-12-11T00:00:00Z", format: "mini", prints: [{ index: 0, copies: 2 }, { index: 1, copies: 1 }] }),
    pooled({ id: "1", name: "#1", createdAt: "2026-12-10T00:00:00Z", format: "mini", prints: [{ index: 0, copies: 1, sheeted: 1 }, { index: 1, copies: 3, sheeted: 1 }] }),
    pooled({ id: "3", name: "#3", createdAt: "2026-12-12T00:00:00Z", format: "retro-a6", prints: [{ index: 0, copies: 1 }], status: "done" }),
  ];
  const waiting = collectPrints(orders);

  // #1 has two copies of one print left, #2 has three prints, #3 is done.
  assert.deepEqual(waiting.map((print) => print.orderName), ["#1", "#1", "#2", "#2", "#2"]);
  // Prints from before jobs do not say what they are; their item does.
  assert.ok(waiting.every((print) => print.piece === "mini"));
});

test("two copies of a split come out as two whole sets, each panel numbered", () => {
  const order = pooled({ id: "1", name: "#1009", createdAt: "2026-12-10T00:00:00Z", format: "mini", prints: [] });
  order.items[0].prints = [0, 1, 2].map((index) => ({
    index,
    piece: "A4-panel" as const,
    file: `A4-panel/1-${index}.png`,
    copies: 2,
    sheeted: 0,
  }));
  assert.deepEqual(
    collectPrints([order]).map((print) => print.label),
    ["#1009 1/3", "#1009 2/3", "#1009 3/3", "#1009 1/3", "#1009 2/3", "#1009 3/3"],
  );
});

/* ------------------------------------------------------------------- images */

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "studio-sheets-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function pixel(path: string, x: number, y: number) {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return { r: data[at], g: data[at + 1], b: data[at + 2] };
}

test("a photo print is the photo in its window on a white border, true size", async () => {
  // A wide red photo: the window is cut from its centre.
  const source = join(dir, "wide.png");
  await sharp({ create: { width: 2400, height: 1800, channels: 3, background: { r: 220, g: 30, b: 30 } } })
    .png()
    .toFile(source);

  const out = join(dir, "print.png");
  const format = PHOTO_FORMATS["retro-35x42"];
  await renderPhotoPrint({ sourcePath: source, workDir: join(dir, "w1"), outPath: out, format, label: "t" });

  const layout = printLayout(format);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, layout.paper.width);
  assert.equal(meta.height, layout.paper.height);
  assert.equal(meta.density, 300);

  // White border, red photo.
  const border = await pixel(out, 5, 5);
  assert.deepEqual(border, { r: 255, g: 255, b: 255 });
  const bottomBorder = await pixel(out, 500, layout.paper.height - 20);
  assert.deepEqual(bottomBorder, { r: 255, g: 255, b: 255 });
  const photo = await pixel(out, layout.window.x + 20, layout.window.y + 20);
  assert.ok(photo.r > 180 && photo.g < 80 && photo.b < 80);
  const inside = await pixel(out, layout.window.x + layout.window.width - 5, layout.window.y + layout.window.height - 5);
  assert.ok(inside.r > 180 && inside.g < 80);
});

/** Red left third, blue the rest: shows which way round an image ended up. */
async function flag(name: string, width: number, height: number): Promise<string> {
  const path = join(dir, name);
  const red = await sharp({
    create: { width: Math.round(width / 3), height, channels: 3, background: { r: 200, g: 0, b: 0 } },
  })
    .png()
    .toBuffer();
  await sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 200 } } })
    .composite([{ input: red, left: 0, top: 0 }])
    .png({ compressionLevel: 1 })
    .toFile(path);
  return path;
}

async function reader(jpeg: Buffer) {
  const meta = await sharp(jpeg).metadata();
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  return {
    meta,
    at: (x: number, y: number) => {
      const i = (y * info.width + x) * info.channels;
      return { r: data[i], g: data[i + 1], b: data[i + 2] };
    },
  };
}

type Colour = { r: number; g: number; b: number };
const isRed = (c: Colour) => c.r > 150 && c.b < 90;
const isBlue = (c: Colour) => c.b > 150 && c.r < 90;
const isWhite = (c: Colour) => c.r > 250 && c.g > 250 && c.b > 250;
const isMark = (c: Colour) => c.r < 180 && Math.abs(c.r - c.b) < 30;

test("an A4 is drawn whole, turned, with its white border and marks outside it", async () => {
  const file = await flag("a4.png", 2480, 3508);
  const [sheet] = planSheets([{ piece: "A4" as const, label: "#1012" }]);
  const { meta, at } = await reader(await drawSheet(sheet, () => file));
  assert.deepEqual([meta.width, meta.height, meta.density], [3750, 5550, 300]);

  const { cell, art } = sheetPieces(sheet)[0];
  assert.deepEqual([art.width, art.height], [3508, 2480]);
  // Turned clockwise, the art's left (red) edge is along the top; all four
  // corners of the art are there, right up to the border.
  assert.ok(isRed(at(art.x + 4, art.y + 4)) && isRed(at(art.x + art.width - 5, art.y + 4)));
  assert.ok(isBlue(at(art.x + 4, art.y + art.height - 5)));
  assert.ok(isBlue(at(art.x + art.width - 5, art.y + art.height - 5)));

  // White all round it, then the marks, in line with the cut.
  const middle = art.y + art.height / 2;
  for (let x = cell.x; x < art.x - 8; x += 1) assert.ok(isWhite(at(x, middle)), "border not white");
  assert.ok(isMark(at(cell.x - 20, cell.y - 1)), "no mark beside the top cut");
  assert.ok(isMark(at(cell.x - 1, cell.y - 20)), "no mark above the left cut");
  // Beside the poster as well: once the rows are cut apart, that is all there is.
  assert.ok(isMark(at(cell.x - 1, Math.round(middle))), "no line down the left side");
  assert.ok(isMark(at(cell.x + cell.width, Math.round(middle))), "no line down the right side");
});

test("a line shows along every side of every print, in the file and in the preview", async () => {
  const white = join(dir, "white.png");
  await sharp({ create: { width: 300, height: 420, channels: 3, background: "#ffffff" } }).png().toFile(white);

  const mixes: Partial<Record<PieceId, number>>[] = [
    { A5: 3 },
    { A3: 1 },
    { A4: 1, A5: 1 },
    { "A4-panel": 2 },
    { mini: 16 },
    { "retro-35x42": 10 },
    { "retro-a6": 2, "retro-35x42": 3, mini: 3 },
  ];
  for (const mix of mixes) {
    const [sheet] = planSheets(prints(mix));
    const cells = sheetPieces(sheet).map(({ cell }) => cell);
    for (const scale of [1, 0.2]) {
      const { at } = await reader(await drawSheet(sheet, () => white, scale));
      const dark = (x: number, y: number) => isMark(at(Math.round(x), Math.round(y)));
      const what = `${JSON.stringify(mix)} at ${scale}`;
      for (const cell of cells) {
        const left = Math.round(cell.x * scale);
        const right = Math.round((cell.x + cell.width) * scale);
        const top = Math.round(cell.y * scale);
        const bottom = Math.round((cell.y + cell.height) * scale);
        const joined = (y: number) =>
          cells.some((other) => other !== cell && other.x === cell.x && (other.y === y || other.y + other.height === y));
        for (let part = 0.05; part < 1; part += 0.1) {
          const x = left + (right - left) * part;
          const y = top + (bottom - top) * part;
          assert.ok(dark(left - 1, y), `${what}: no line on the left`);
          assert.ok(dark(right, y), `${what}: no line on the right`);
          assert.ok(joined(cell.y) || dark(x, top - 1), `${what}: no line above`);
          assert.ok(joined(cell.y + cell.height) || dark(x, bottom), `${what}: no line below`);
        }
      }
    }
  }
});

test("a landscape A4 needs no turn, a landscape A5 does", async () => {
  const a4 = await flag("a4-wide.png", 3508, 2480);
  const a5 = await flag("a5-wide.png", 2480, 1748);
  const sheets = planSheets([
    { piece: "A4" as const, label: "#1", file: a4 },
    { piece: "A5" as const, label: "#2", file: a5 },
  ]);
  assert.equal(sheets.length, 1);
  const { at } = await reader(await drawSheet(sheets[0], (print) => print.file));
  const [first, second] = sheetPieces(sheets[0]);

  assert.ok(isRed(at(first.art.x + 10, first.art.y + first.art.height - 10)), "A4 should lie as it is");
  assert.ok(isBlue(at(first.art.x + first.art.width - 10, first.art.y + 10)));
  assert.ok(isRed(at(second.art.x + second.art.width - 10, second.art.y + 10)), "A5 should be turned");
  assert.ok(isBlue(at(second.art.x + 10, second.art.y + second.art.height - 10)));
});

test("a 13 × 19 fills its file at its own pixels and true density", async () => {
  const file = await flag("super.png", 3125, 4625);
  const [sheet] = planSheets([{ piece: "13x19" as const, label: "#1012" }]);
  const { meta, at } = await reader(await drawSheet(sheet, () => file));
  assert.deepEqual([meta.width, meta.height, meta.density], [3125, 4625, 250]);
  assert.ok(isRed(at(2, 2)) && isBlue(at(3122, 2)) && isBlue(at(3122, 4622)));
});

test("pocket prints are turned, in their own cells, with the number beside them", async () => {
  const file = await flag("pocket.png", 750, 1050);
  const [sheet] = planSheets([
    { piece: "mini" as const, label: "#7" },
    { piece: "mini" as const, label: "#7" },
  ]);
  const { meta, at } = await reader(await drawSheet(sheet, () => file));
  assert.deepEqual([meta.width, meta.height], [3450, 5250]);

  for (const { cell } of sheetPieces(sheet)) {
    assert.deepEqual([cell.width, cell.height], [1050, 750]);
    assert.ok(isRed(at(cell.x + 500, cell.y + 10)));
    assert.ok(isBlue(at(cell.x + 500, cell.y + cell.height - 10)));
    const label = labelRect("12x18", cell, "#7");
    let dark = 0;
    for (let y = label.y; y < label.y + label.height; y += 1) {
      for (let x = label.x; x < label.x + label.width; x += 1) if (at(x, y).r < 90) dark += 1;
    }
    assert.ok(dark > 100, "no order number");
  }
  // The unused third place in the row is blank.
  const { cell } = sheetPieces(sheet)[1];
  assert.ok(isWhite(at(cell.x + cell.width + sheet.rows[0].gapX + 300, cell.y + 300)));
});

test("a poster in a wider colour space is converted, not pasted in raw", async () => {
  const file = join(dir, "p3.png");
  await sharp({ create: { width: 1748, height: 2480, channels: 3, background: { r: 200, g: 60, b: 40 } } })
    .withIccProfile("p3")
    .png()
    .toFile(file);
  const raw = (await sharp(file, { ignoreIcc: true }).raw().toBuffer()).subarray(0, 3);
  const [sheet] = planSheets([{ piece: "A5" as const, label: "#1" }]);
  const { at } = await reader(await drawSheet(sheet, () => file));
  const { art } = sheetPieces(sheet)[0];
  const shown = at(art.x + 500, art.y + 500);

  // The file's own numbers differ from sRGB's; the sheet has the sRGB ones.
  assert.ok(Math.abs(raw[0] - 200) > 5, "the test file should carry different numbers");
  assert.ok(Math.abs(shown.r - 200) <= 4 && Math.abs(shown.g - 60) <= 4 && Math.abs(shown.b - 40) <= 4, JSON.stringify(shown));
});
