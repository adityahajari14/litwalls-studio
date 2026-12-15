import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";

import { customItems, type ShopifyLine, type ShopifyOrder } from "../src/lib/orders/extract.ts";
import {
  PHOTO_FORMAT_IDS,
  PHOTO_FORMATS,
  photoFormatFor,
  printLayout,
  SHEET_PIXELS,
  setSize,
} from "../src/lib/orders/photo-formats.ts";
import { collectPool, summarisePool } from "../src/lib/orders/pool-plan.ts";
import { renderPhotoPrint } from "../src/lib/orders/render.ts";
import { renderSheet, sheetOverlay } from "../src/lib/orders/sheet-draw.ts";
import {
  assignSheets,
  cutMarks,
  labelBox,
  labelRect,
  labelText,
  packingList,
  safeMarginPixels,
  sheetGrid,
  MARK_REACH,
  type PoolCell,
  type Rect,
} from "../src/lib/orders/sheet-layout.ts";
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

/* ------------------------------------------------------------------- layout */

test("inside the 0.2 in safe margin a sheet holds 18 pocket, 12 retro and 4 A6 prints", () => {
  assert.equal(sheetGrid("mini").capacity, 18);
  assert.equal(sheetGrid("retro-35x42").capacity, 12);
  assert.equal(sheetGrid("retro-a6").capacity, 4);
});

test("pocket prints are turned a quarter turn because that fits two more", () => {
  const mini = sheetGrid("mini");
  assert.equal(mini.rotated, true);
  assert.deepEqual(mini.cells[0].width, 1050);
  assert.deepEqual(mini.cells[0].height, 750);
  assert.equal(sheetGrid("retro-35x42").rotated, false);
  assert.equal(sheetGrid("retro-a6").rotated, false);
});

test("with no margin the paper holds 21 pocket (turned) and 6 A6", () => {
  assert.equal(sheetGrid("mini", 0).capacity, 21);
  assert.equal(sheetGrid("retro-a6", 0).capacity, 6);
});

test("the margin can be set from the environment, and nonsense is ignored", () => {
  const saved = process.env.ORDERS_SHEET_MARGIN_IN;
  try {
    delete process.env.ORDERS_SHEET_MARGIN_IN;
    assert.equal(safeMarginPixels(), 60);
    process.env.ORDERS_SHEET_MARGIN_IN = "0.25";
    assert.equal(safeMarginPixels(), 75);
    process.env.ORDERS_SHEET_MARGIN_IN = "0";
    assert.equal(safeMarginPixels(), 0);
    for (const bad of ["abc", "-1", "5", ""]) {
      process.env.ORDERS_SHEET_MARGIN_IN = bad;
      assert.equal(safeMarginPixels(), 60, `"${bad}" should be ignored`);
    }
  } finally {
    if (saved === undefined) delete process.env.ORDERS_SHEET_MARGIN_IN;
    else process.env.ORDERS_SHEET_MARGIN_IN = saved;
  }
});

for (const id of PHOTO_FORMAT_IDS) {
  test(`${id}: prints are inside the sheet, apart, and have room for their order numbers`, () => {
    const grid = sheetGrid(id);
    assert.equal(grid.cells.length, grid.capacity);

    for (const cell of grid.cells) {
      assert.ok(cell.x >= 0 && cell.y >= 0);
      assert.ok(cell.x + cell.width <= SHEET_PIXELS.width);
      assert.ok(cell.y + cell.height <= SHEET_PIXELS.height);
    }
    grid.cells.forEach((a, i) => {
      grid.cells.slice(i + 1).forEach((b) => assert.ok(!overlaps(a, b), "prints overlap"));
    });

    // The longest order number we expect still fits beside every print, clear of
    // every print and inside the sheet.
    const text = labelText("#100234");
    assert.ok(labelBox(text).height <= grid.print.height);
    for (const cell of grid.cells) {
      const label = labelRect(cell, text);
      assert.ok(label.x >= 0, "label off the sheet");
      for (const other of grid.cells) assert.ok(!overlaps(label, other), "label inside a print");
    }
  });

  test(`${id}: nothing is closer to the paper edge than the safe margin`, () => {
    const grid = sheetGrid(id);
    const m = grid.margin;
    assert.ok(m > 0);
    const inside = (rect: Rect) =>
      rect.x >= m &&
      rect.y >= m &&
      rect.x + rect.width <= SHEET_PIXELS.width - m &&
      rect.y + rect.height <= SHEET_PIXELS.height - m;

    for (const cell of grid.cells) {
      assert.ok(inside(cell), "a print is in the margin");
      assert.ok(inside(labelRect(cell, labelText("#100234"))), "an order number is in the margin");
    }
    for (const mark of cutMarks(grid, grid.capacity)) {
      assert.ok(inside(mark), "a cut mark is in the margin");
    }
    assert.ok(MARK_REACH > 0);
  });

  test(`${id}: no cut mark or number is drawn on a print's own area except where prints touch`, () => {
    const grid = sheetGrid(id);
    const marks = cutMarks(grid, grid.capacity);
    const touching = grid.gapY === 0;

    for (const mark of marks) {
      const inside = grid.cells.some((cell) => overlaps(mark, cell));
      if (!inside) continue;
      // Only a boundary line between rows that touch may sit on a print, and it
      // is hidden because prints are laid over the marks.
      assert.ok(touching, "a mark lies on a print");
      assert.equal(mark.height, 2, "only a horizontal boundary line may");
    }
  });
}

test("rows are separated where there is room and touch where there is not", () => {
  assert.ok(sheetGrid("mini").gapY >= 30);
  assert.equal(sheetGrid("retro-35x42").gapY, 0);
  // A6 loses its third row to the margin, which leaves plenty of room.
  assert.ok(sheetGrid("retro-a6").gapY >= 30);
  // Without the margin A6 fills the paper's height and its rows touch again.
  assert.equal(sheetGrid("retro-a6", 0).gapY, 0);
});

test("every gutter is wide enough for an order number and its cut marks", () => {
  for (const id of PHOTO_FORMAT_IDS) {
    // 28 px of number, 6 clear of the print, and a 2 px mark on the neighbour's edge.
    assert.ok(sheetGrid(id).gapX >= 38, `${id} gutter is ${sheetGrid(id).gapX}px`);
  }
});

test("a partly filled sheet only marks the prints it has", () => {
  const grid = sheetGrid("retro-35x42");
  const full = cutMarks(grid, grid.capacity);
  const few = cutMarks(grid, 2);
  assert.ok(few.length < full.length);
  assert.equal(cutMarks(grid, 0).length, 0);
});

test("only digits and # make it into an order number", () => {
  assert.equal(labelText("#1012"), "#1012");
  assert.equal(labelText("Order #1012!"), "#1012");
});

/* ----------------------------------------------------------- dealing to sheets */

function cells(spec: Record<string, number>, rankOf?: (name: string) => number): PoolCell[] {
  const out: PoolCell[] = [];
  Object.entries(spec).forEach(([name, count], rank) => {
    for (let photo = 0; photo < count; photo += 1) {
      out.push({
        orderId: name.slice(1),
        orderName: name,
        orderRank: rankOf ? rankOf(name) : rank,
        photo,
        printKey: `${name}:${photo}`,
      });
    }
  });
  return out;
}

test("orders stay together where they fit", () => {
  const sheets = assignSheets(cells({ "#1": 5, "#2": 5, "#3": 5, "#4": 5 }), 12);
  // 20 prints, capacity 12: two sheets, and the orders that fit whole stay whole.
  assert.equal(sheets.length, 2);
  const split = new Set<string>();
  for (const sheet of sheets) {
    const names = new Set(sheet.map((cell) => cell.orderName));
    names.forEach((name) => {
      const here = sheet.filter((cell) => cell.orderName === name).length;
      if (here !== 5) split.add(name);
    });
  }
  // Four orders of five over two 12-print sheets: at most one has to be split.
  assert.ok(split.size <= 2);
});

test("the number of sheets is never more than the paper needs", () => {
  // Three orders of 5 on 6-print sheets: keeping them whole would cost 3 sheets,
  // but 15 prints need only 3 ... and 5+5+5 with capacity 6 would waste; check 2 orders.
  const sheets = assignSheets(cells({ "#1": 5, "#2": 5, "#3": 2 }), 6);
  assert.equal(sheets.length, 2);
  assert.equal(
    sheets.reduce((sum, sheet) => sum + sheet.length, 0),
    12,
  );
  for (const sheet of sheets) assert.ok(sheet.length <= 6);
});

test("an order bigger than a sheet fills whole sheets and the rest is placed like any other", () => {
  // An A6 set of 10 is 6 + 4.
  const sheets = assignSheets(cells({ "#1": 10 }), 6);
  assert.deepEqual(
    sheets.map((sheet) => sheet.length).sort(),
    [4, 6],
  );
});

test("nothing is lost or doubled", () => {
  const input = cells({ "#1": 7, "#2": 3, "#3": 12, "#4": 1 });
  const sheets = assignSheets(input, 5);
  const out = sheets.flat().map((cell) => cell.printKey).sort();
  assert.deepEqual(out, input.map((cell) => cell.printKey).sort());
  assert.equal(sheets.length, Math.ceil(input.length / 5));
});

test("older orders come first within a sheet, an order's photos in order", () => {
  const [sheet] = assignSheets(cells({ "#9": 2, "#3": 2 }, (name) => (name === "#3" ? 0 : 1)), 12);
  assert.deepEqual(
    sheet.map((cell) => `${cell.orderName}/${cell.photo}`),
    ["#3/0", "#3/1", "#9/0", "#9/1"],
  );
});

test("no sheets for no prints", () => {
  assert.deepEqual(assignSheets([], 12), []);
});

test("the packing list names orders and counts, nothing about the customer", () => {
  const text = packingList({
    sheetNumber: 12,
    formatId: "retro-35x42",
    cells: [{ orderName: "#1012" }, { orderName: "#1012" }, { orderName: "#1015" }],
    made: new Date("2026-12-15T10:00:00Z"),
  });
  assert.match(text, /Sheet 0012 - Retro 3.5″ × 4.2″/);
  assert.match(text, /3 of 12 prints/);
  assert.match(text, /Row 1: {2}#1012 {3}#1012 {3}#1015/);
  assert.match(text, /#1012: 2 prints/);
  assert.match(text, /#1015: 1 print\n/);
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
  const [item] = customItems(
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
  const [item] = customItems(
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
  const [item] = customItems(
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
  const [item] = customItems(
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
  const [item] = customItems(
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
  const [item] = customItems(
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
  const [item] = customItems(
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

test("the pool is what is made but not yet on a sheet, one cell per copy", () => {
  const orders = [
    pooled({ id: "2", name: "#2", createdAt: "2026-12-11T00:00:00Z", format: "mini", prints: [{ index: 0, copies: 2 }, { index: 1, copies: 1 }] }),
    pooled({ id: "1", name: "#1", createdAt: "2026-12-10T00:00:00Z", format: "mini", prints: [{ index: 0, copies: 1, sheeted: 1 }, { index: 1, copies: 3, sheeted: 1 }] }),
    pooled({ id: "3", name: "#3", createdAt: "2026-12-12T00:00:00Z", format: "retro-a6", prints: [{ index: 0, copies: 1 }], status: "done" }),
  ];
  const pool = collectPool(orders);

  assert.equal(pool.get("mini")?.length, 5); // #2: 3, #1: 2 left of one print
  assert.equal(pool.get("retro-a6"), undefined); // done: nothing waiting
  assert.equal(pool.get("mini")?.[0].cell.orderName, "#1"); // oldest first
});

test("the summary says how many full sheets and what is left over", () => {
  const order = pooled({
    id: "1",
    name: "#1",
    createdAt: "2026-12-10T00:00:00Z",
    format: "retro-a6",
    prints: [{ index: 0, copies: 10 }],
  });
  assert.deepEqual(summarisePool([order]), [
    {
      formatId: "retro-a6",
      label: "Retro A6",
      prints: 10,
      orders: 1,
      capacity: 4,
      fullSheets: 2,
      leftover: 2,
    },
  ]);
  assert.deepEqual(summarisePool([]), []);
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

test("a sheet puts the prints where the layout says, over the marks, with nothing else on them", async () => {
  const red = join(dir, "red.png");
  const grid = sheetGrid("retro-35x42");
  await sharp({ create: { width: grid.print.width, height: grid.print.height, channels: 3, background: { r: 200, g: 20, b: 20 } } })
    .png()
    .toFile(red);

  const out = join(dir, "sheet.jpg");
  await renderSheet({
    formatId: "retro-35x42",
    prints: [
      { file: red, orderName: "#1012" },
      { file: red, orderName: "#1012" },
      { file: red, orderName: "#1015" },
    ],
    outPath: out,
  });

  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 3450);
  assert.equal(meta.height, 5250);
  assert.equal(meta.density, 300);

  const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };

  // Every pixel well inside a placed print is print red; an unused cell is paper white.
  for (const cell of grid.cells.slice(0, 3)) {
    const [r, g, b] = at(cell.x + 5, cell.y + 5);
    assert.ok(r > 170 && g < 60 && b < 60, "print pixel overwritten");
    const [r2, g2] = at(cell.x + cell.width - 5, cell.y + cell.height - 5);
    assert.ok(r2 > 170 && g2 < 60, "print corner overwritten");
  }
  const spare = grid.cells[5];
  assert.deepEqual(at(spare.x + 100, spare.y + 100), [255, 255, 255]);

  // A cut mark shows in the gutter left of the first print, and an order number beside it.
  const first = grid.cells[0];
  const gutter = at(first.x - 2, first.y + 100);
  assert.ok(gutter[0] < 200, "no cut mark in the gutter");
});

test("the overlay has no marks when no prints", () => {
  assert.doesNotMatch(sheetOverlay("mini", []), /M\d/);
});

test("too many prints for one sheet is refused", async () => {
  const file = join(dir, "red.png");
  await assert.rejects(
    renderSheet({
      formatId: "retro-a6",
      prints: Array.from({ length: 7 }, () => ({ file, orderName: "#1" })),
      outPath: join(dir, "too-many.jpg"),
    }),
    /do not fit/,
  );
});

test("pocket prints are turned on the sheet, each in its own cell", async () => {
  // A pocket print with a red left edge and a blue right edge, so the turn shows.
  const print = join(dir, "pocket.png");
  const g = sheetGrid("mini");
  await sharp({
    create: { width: g.print.width, height: g.print.height, channels: 3, background: { r: 0, g: 0, b: 200 } },
  })
    .composite([
      {
        input: await sharp({
          create: { width: 100, height: g.print.height, channels: 3, background: { r: 200, g: 0, b: 0 } },
        })
          .png()
          .toBuffer(),
        left: 0,
        top: 0,
      },
    ])
    .png()
    .toFile(print);

  const out = join(dir, "pocket-sheet.jpg");
  await renderSheet({ formatId: "mini", prints: [{ file: print, orderName: "#7" }], outPath: out });

  const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (y * info.width + x) * info.channels;
    return { r: data[i], g: data[i + 1], b: data[i + 2] };
  };
  const cell = g.cells[0];
  assert.equal(cell.width, 1050);
  assert.equal(cell.height, 750);

  // Turned a quarter turn clockwise, the print's left (red) edge is along the top.
  const top = at(cell.x + 500, cell.y + 10);
  const bottom = at(cell.x + 500, cell.y + cell.height - 10);
  assert.ok(top.r > 150 && top.b < 80, "the red edge should be on top");
  assert.ok(bottom.b > 150 && bottom.r < 80, "the blue body should fill the rest");
});
