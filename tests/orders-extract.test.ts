import assert from "node:assert/strict";
import { test } from "node:test";

import { cropPixels, centredCover, parseCropNote } from "../src/lib/orders/crop-note.ts";
import {
  orderItems,
  isShopifyFileUrl,
  numericId,
  panelOf,
  photoIndex,
  printFileNames,
  printFilesFor,
  sizeIdFromLabel,
  type ShopifyLine,
  type ShopifyOrder,
} from "../src/lib/orders/extract.ts";
import { itemFolderName } from "../src/lib/orders/process.ts";
import { initialStatus } from "../src/lib/orders/process.ts";
import { INTERRUPTED, jobState, viewOrder } from "../src/lib/orders/view.ts";
import type { StudioOrder } from "../src/lib/orders/types.ts";

const CDN = "https://cdn.shopify.com/s/files/1/0684/9826/0142/files/photo.jpg";

function line(over: Partial<ShopifyLine> & { handle?: string; size?: string }): ShopifyLine {
  const { handle = "custom-poster", size, ...rest } = over;
  return {
    id: "gid://shopify/LineItem/1",
    title: "Custom Poster",
    variantTitle: size ?? "A4",
    quantity: 1,
    product: { handle },
    variant: size === undefined ? { selectedOptions: [{ name: "Size", value: "A4" }] } : { selectedOptions: [{ name: "Size", value: size }] },
    customAttributes: [{ key: "Artwork", value: CDN }],
    ...rest,
  };
}

function order(lines: ShopifyLine[]): ShopifyOrder {
  return {
    id: "gid://shopify/Order/6001234567",
    name: "#1012",
    createdAt: "2026-12-10T08:00:00Z",
    cancelledAt: null,
    tags: [],
    lines,
  };
}

test("an order id is the number off the end of the gid", () => {
  assert.equal(numericId("gid://shopify/Order/6001234567"), "6001234567");
});

test("photo keys count from the first: Artwork, Artwork 2, Artwork 3", () => {
  assert.equal(photoIndex("Artwork", "Artwork"), 0);
  assert.equal(photoIndex("Artwork 2", "Artwork"), 1);
  assert.equal(photoIndex("Artwork 10", "Artwork"), 9);
  assert.equal(photoIndex("Crop 3", "Artwork"), null);
  assert.equal(photoIndex("Artwork notes", "Artwork"), null);
});

test("sizes are read from the option the customer picked", () => {
  assert.equal(sizeIdFromLabel("A5"), "A5");
  assert.equal(sizeIdFromLabel("a4"), "A4");
  assert.equal(sizeIdFromLabel("A3"), "A3");
  assert.equal(sizeIdFromLabel("A4 / Set of 5"), "A4");
  assert.equal(sizeIdFromLabel("Poster"), null);
  assert.equal(sizeIdFromLabel(""), null);
  assert.equal(sizeIdFromLabel(undefined), null);
});

test("a poster line becomes one waiting item at the size bought", () => {
  const [item] = orderItems(order([line({ size: "A3", quantity: 2 })]));
  assert.equal(item.kind, "poster");
  assert.equal(item.sizeId, "A3");
  assert.equal(item.quantity, 2);
  assert.equal(item.status, "waiting");
  assert.deepEqual(item.photos, [{ index: 0, url: CDN }]);
});

test("only a single poster marked No border loses its border", () => {
  const border = (value: string) => ({ key: "Border", value });
  const art = { key: "Artwork", value: CDN };
  const [plain, framed, old, split, catalogue] = orderItems(
    order([
      line({ customAttributes: [art, border("No border")] }),
      line({ customAttributes: [art, border("White border")] }),
      line({}),
      line({ handle: "custom-split-poster", customAttributes: [art, border("No border")] }),
      line({ handle: "ferrari", customAttributes: [border("No border")] }),
    ]),
  );
  assert.equal(plain.borderless, true);
  assert.equal(framed.borderless, undefined);
  assert.equal(old.borderless, undefined);
  assert.equal(split.borderless, undefined);
  assert.equal(catalogue.borderless, true);
  assert.equal(itemFolderName(plain, new Set()), "Custom Poster - A4 (no border)");
});

test("a split poster is its own kind", () => {
  const [item] = orderItems(
    order([line({ handle: "custom-split-poster", title: "Custom Split Poster", size: "A4" })]),
  );
  assert.equal(item.kind, "split");
  assert.equal(item.sizeId, "A4");
  assert.equal(item.status, "waiting");
});

test("a catalogue poster points at its own Drive folder; a product without one fails", () => {
  const poster = line({ handle: "bmw-m4-03-cars-posters", size: "A4", customAttributes: [] });
  poster.product = {
    handle: "bmw-m4-03-cars-posters",
    driveFolder: { value: "https://drive.google.com/drive/folders/1AbC-d_9" },
  };
  const items = orderItems(
    order([poster, line({ handle: "double-sided-tape", customAttributes: [] })]),
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "catalogue");
  assert.equal(items[0].sizeId, "A4");
  assert.equal(items[0].printFolderId, "1AbC-d_9");
  assert.equal(items[0].status, "waiting");
  assert.equal(items[1].status, "failed");
  assert.match(items[1].error ?? "", /no Drive folder link/);
});

test("a catalogue poster whose size can't be read, or whose product is gone, fails", () => {
  const odd = line({ handle: "bmw-m4-03-cars-posters", size: "Jumbo", customAttributes: [] });
  odd.product = {
    handle: "bmw-m4-03-cars-posters",
    driveFolder: { value: "https://drive.google.com/drive/folders/abc" },
  };
  const gone = line({ customAttributes: [] });
  gone.product = null;
  const [a, b] = orderItems(order([odd, gone]));
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /Jumbo/);
  assert.equal(b.status, "failed");
  assert.match(b.error ?? "", /no longer in the store/);
});

test("the free-gift pack is made like any set, with every photo in order", () => {
  const [item] = orderItems(
    order([
      line({
        handle: "retro-prints",
        title: "Retro Prints",
        size: '3.5" × 4.2"',
        customAttributes: [
          { key: "_gift", value: "1" },
          { key: "Artwork 2", value: `${CDN}?2` },
          { key: "Artwork", value: CDN },
          { key: "Crop 2", value: "crop from left 0%, top 0%, width 50%, height 50%" },
        ],
      }),
    ]),
  );
  assert.equal(item.kind, "photo-set");
  assert.equal(item.status, "waiting");
  assert.equal(item.format, "retro-35x42");
  assert.equal(item.gift, true);
  assert.deepEqual(
    item.photos.map((photo) => photo.index),
    [0, 1],
  );
  assert.equal(item.photos[1].crop, "crop from left 0%, top 0%, width 50%, height 50%");
});

test("a custom line with no photo fails with a reason instead of vanishing", () => {
  const [item] = orderItems(order([line({ customAttributes: [] })]));
  assert.equal(item.status, "failed");
  assert.match(item.error ?? "", /no artwork/i);
});

test("an unknown size is kept as null so it can be refused, not guessed", () => {
  const [item] = orderItems(order([line({ size: "Jumbo" })]));
  assert.equal(item.sizeId, null);
  assert.equal(item.sizeLabel, "Jumbo");
});

test("the customer's note is carried across", () => {
  const [item] = orderItems(
    order([line({ customAttributes: [{ key: "Artwork", value: CDN }, { key: "Note", value: "  Please keep the border  " }] })]),
  );
  assert.equal(item.note, "Please keep the border");
});

test("only Shopify's own file hosts are ever fetched", () => {
  assert.equal(isShopifyFileUrl(CDN), true);
  assert.equal(isShopifyFileUrl("https://litwalls.myshopify.com/cdn/shop/files/a.jpg"), true);
  assert.equal(isShopifyFileUrl("http://cdn.shopify.com/a.jpg"), false);
  assert.equal(isShopifyFileUrl("https://evil.example.com/cdn.shopify.com/a.jpg"), false);
  assert.equal(isShopifyFileUrl("https://cdn.shopify.com.evil.example/a.jpg"), false);
  assert.equal(isShopifyFileUrl("file:///c:/secrets.txt"), false);
  assert.equal(isShopifyFileUrl("not a url"), false);
});

/* ------------------------------------------------------------ crop notes */

test("a crop note is read back into a rectangle", () => {
  const note = parseCropNote("crop from left 12.5%, top 3%, width 80%, height 60%");
  assert.deepEqual(note, {
    rotation: 0,
    rect: { x: 0.125, y: 0.03, width: 0.8, height: 0.6 },
  });
});

test("a rotation comes with it", () => {
  const note = parseCropNote("rotate 90° clockwise, then crop from left 0%, top 10%, width 100%, height 50%");
  assert.equal(note?.rotation, 90);
  assert.deepEqual(note?.rect, { x: 0, y: 0.1, width: 1, height: 0.5 });
});

test("text that is not a crop, or points off the image, is refused", () => {
  assert.equal(parseCropNote(undefined), null);
  assert.equal(parseCropNote(""), null);
  assert.equal(parseCropNote("please crop it nicely"), null);
  assert.equal(parseCropNote("crop from left 60%, top 0%, width 60%, height 50%"), null);
  assert.equal(parseCropNote("crop from left 0%, top 0%, width 0%, height 50%"), null);
  assert.equal(parseCropNote("rotate 45° clockwise, then crop from left 0%, top 0%, width 10%, height 10%"), null);
});

test("crop pixels stay inside the image", () => {
  const box = cropPixels({ x: 0.9999, y: 0.9999, width: 0.5, height: 0.5 }, { width: 100, height: 100 });
  assert.ok(box.left + box.width <= 100);
  assert.ok(box.top + box.height <= 100);
  assert.ok(box.width >= 1 && box.height >= 1);
});

test("the cover trim takes the biggest centred area of the print's shape", () => {
  // 200 x 400 into a 2:3 print: full width, 300 tall, centred.
  assert.deepEqual(centredCover({ width: 200, height: 400 }, 2 / 3), {
    left: 0,
    top: 50,
    width: 200,
    height: 300,
  });
  // 400 x 200 into 2:3: full height, 133 wide, centred.
  const wide = centredCover({ width: 400, height: 200 }, 2 / 3);
  assert.equal(wide.height, 200);
  assert.equal(wide.width, 133);
  assert.equal(wide.top, 0);
  assert.equal(wide.left, Math.floor((400 - 133) / 2));
});

/* ----------------------------------------------------- folders and status */

test("two lines with the same name and size get different folders", () => {
  const taken = new Set<string>();
  const [a, b] = orderItems(
    order([line({ size: "A4" }), line({ id: "gid://shopify/LineItem/2", size: "A4" })]),
  );
  assert.equal(itemFolderName(a, taken), "Custom Poster - A4");
  assert.equal(itemFolderName(b, taken), "Custom Poster - A4 (2)");
});

test("copies show in the folder name", () => {
  const [item] = orderItems(order([line({ size: "A3", quantity: 3 })]));
  assert.equal(itemFolderName(item, new Set()), "Custom Poster - A3 x3");
});

test("an order's first status comes from its items", () => {
  const poster = orderItems(order([line({})]));
  const photos = orderItems(
    order([
      line({
        handle: "retro-prints",
        size: "A6",
        customAttributes: [
          { key: "_gift", value: "1" },
          { key: "Artwork", value: CDN },
        ],
      }),
    ]),
  );
  const empty = orderItems(order([line({ customAttributes: [] })]));

  assert.equal(initialStatus(poster), "waiting");
  assert.equal(initialStatus(photos), "waiting");
  assert.equal(initialStatus(empty), "failed");
  assert.equal(initialStatus([...poster, ...photos]), "waiting");
});

test("an order marked processing that nothing is working on is shown as stopped", () => {
  const stored: StudioOrder = {
    id: "6001234567",
    name: "#1012",
    createdAt: "2026-12-10T08:00:00Z",
    items: orderItems(order([line({})])).map((item) => ({ ...item, status: "processing" as const })),
    status: "processing",
    activity: "Custom Poster: uploading 1 of 2 to Drive",
    markedInShopify: false,
    seenAt: 1,
    updatedAt: 1,
  };

  const stopped = viewOrder(stored, false);
  assert.equal(stopped.status, "waiting");
  assert.equal(stopped.error, INTERRUPTED);
  assert.equal(stopped.activity, undefined);
  assert.equal(stopped.items[0].status, "waiting");

  const running = viewOrder(stored, true);
  assert.equal(running.status, "processing");
  assert.equal(running.activity, stored.activity);
});

test("the screen is never given a customer's file link", () => {
  const stored: StudioOrder = {
    id: "6001234567",
    name: "#1012",
    createdAt: "2026-12-10T08:00:00Z",
    items: orderItems(order([line({})])),
    status: "waiting",
    markedInShopify: false,
    seenAt: 1,
    updatedAt: 1,
  };
  assert.ok(!JSON.stringify(viewOrder(stored, false)).includes("cdn.shopify.com"));
});

/* ------------------------------------------------------------ status view */

test("a job's state follows its orders, its sheets and the worker", () => {
  const idle = null;
  const work = { running: true, sheets: false, stopping: false };
  assert.equal(jobState({}, ["waiting"], work), "preparing");
  assert.equal(jobState({}, ["waiting"], { ...work, running: false }), "queued");
  assert.equal(jobState({}, ["waiting"], { ...work, stopping: true }), "stopping");
  assert.equal(jobState({}, ["partial"], { ...work, sheets: true }), "making");

  assert.equal(jobState({}, ["partial", "partial"], idle), "ready");
  assert.equal(jobState({}, ["partial", "done"], idle), "ready");
  assert.equal(jobState({}, ["partial", "failed", "waiting"], idle), "attention");
  // Studio was closed half way: nobody is working on it, and it says so.
  assert.equal(jobState({}, ["partial", "waiting"], idle), "stopped");
  assert.equal(jobState({}, ["processing"], idle), "stopped");
  assert.equal(jobState({ error: "disk full" }, ["partial"], idle), "attention");

  assert.equal(jobState({ sheetsAt: "x" }, ["done", "done"], idle), "done");
  // Sheets made, but Shopify could not be told about every order.
  assert.equal(jobState({ sheetsAt: "x" }, ["done", "partial"], idle), "attention");
  assert.equal(jobState({ sheetsAt: "x" }, ["failed"], idle), "attention");
});

test("the screen is given links to the order and its folders, and the sheets it is on", () => {
  const items = orderItems(order([line({})]));
  items[0].folderId = "abc123";
  items[0].sheets = [4, 7];
  const stored: StudioOrder = {
    id: "6001234567",
    name: "#1012",
    createdAt: "2026-12-10T08:00:00Z",
    items,
    status: "done",
    driveUrl: "https://drive.google.com/drive/folders/order",
    markedInShopify: true,
    seenAt: 1,
    updatedAt: 1,
  };

  const view = viewOrder(stored, false, "https://admin.shopify.com/store/shop/orders");
  assert.equal(view.shopifyUrl, "https://admin.shopify.com/store/shop/orders/6001234567");
  assert.equal(view.items[0].folderUrl, "https://drive.google.com/drive/folders/abc123");
  assert.deepEqual(view.items[0].sheets, [4, 7]);

  // No store configured: no link rather than a broken one.
  assert.equal(viewOrder(stored, false).shopifyUrl, undefined);
  // No folder yet: no link, and no sheets is an empty list.
  const bare = viewOrder({ ...stored, items: orderItems(order([line({})])) }, false);
  assert.equal(bare.items[0].folderUrl, undefined);
  assert.deepEqual(bare.items[0].sheets, []);
});

test("a catalogue poster's print files are picked by size, whole or in panels", () => {
  const folder = ["original.jpg", "A4.png", "A3.png", "A3-p1.png", "A3-p2.png", "A3-p3.png", "13x19-p2.png", "13x19-p1.png", "A4 copy.png"];
  assert.deepEqual(printFileNames(folder, "A4"), ["A4.png"]);
  assert.deepEqual(printFileNames(folder, "A3"), ["A3-p1.png", "A3-p2.png", "A3-p3.png", "A3.png"]);
  assert.deepEqual(printFileNames(folder, "13x19"), ["13x19-p1.png", "13x19-p2.png"]);
  assert.deepEqual(printFileNames(folder, "A5"), []);
});

test("a folder with both a whole poster and panels is only printed when it is known which was bought", () => {
  const both = ["A3.png", "A3-p1.png", "A3-p2.png", "A3-p3.png"];
  assert.deepEqual(printFilesFor(both, "A3", false), ["A3.png"]);
  assert.deepEqual(printFilesFor(both, "A3", true), ["A3-p1.png", "A3-p2.png", "A3-p3.png"]);
  assert.equal(printFilesFor(both, "A3"), null);
  // Only one kind there: no need to know.
  assert.deepEqual(printFilesFor(["A3.png"], "A3"), ["A3.png"]);
  assert.deepEqual(printFilesFor(both.slice(1), "A3"), both.slice(1));
  assert.deepEqual(printFilesFor([], "A3"), []);
  assert.equal(panelOf("A3-p2.png"), 1);
  assert.equal(panelOf("A3.png"), null);
});

const attrs = (notes: Record<string, string>) => Object.entries(notes).map(([key, value]) => ({ key, value }));

test("a joined line is taken apart into the posters it was made of", () => {
  const items = orderItems(order([
    line({ quantity: 3, customAttributes: attrs({
      "Print 1 copies": "2", "Print 1 Artwork": CDN, "Print 1 Crop": "1,2,3,4", "Print 1 Note": "Matte please",
      "Print 2 copies": "1", "Print 2 Artwork": `${CDN}?2`, "Print 2 Border": "No border",
      coupon: "BUY 4 GET 3 FREE",
    }) }),
    line({ id: "gid://shopify/LineItem/2" }),
  ]));
  assert.deepEqual(items.map((item) => [item.lineId.split("/").pop(), item.quantity, item.photos.length, item.borderless ?? false, item.status]), [
    ["1#1", 2, 1, false, "waiting"],
    ["1#2", 1, 1, true, "waiting"],
    ["2", 1, 1, false, "waiting"],
  ]);
  assert.equal(items[0].note, "Matte please");
  assert.equal(items[0].photos[0].crop, "1,2,3,4");
  assert.equal(items[1].photos[0].url, `${CDN}?2`);
});

test("a joined line split into paid and free copies is not printed twice", () => {
  const notes = attrs({ "Print 1 copies": "4", "Print 2 copies": "3", "Print 2 Border": "No border" });
  const poster = { handle: "mount-fuji", product: { handle: "mount-fuji", driveFolder: { value: "https://drive.google.com/drive/folders/abc" } } };
  const items = orderItems(order([
    line({ ...poster, quantity: 4, customAttributes: notes }),
    line({ ...poster, id: "gid://shopify/LineItem/2", quantity: 3, customAttributes: [...notes, { key: "coupon", value: "x" }] }),
  ]));
  assert.deepEqual(items.map((item) => [item.quantity, item.borderless ?? false, item.status]), [[4, false, "waiting"], [3, true, "waiting"]]);
});

test("a free gift joined to a paid pack keeps its photos apart from it", () => {
  const photos = (n: number) => Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`Print ${n} Artwork${i > 1 ? ` ${i}` : ""}`, `${CDN}?${n}${i}`]));
  const items = orderItems(order([line({
    handle: "mini-pocket-prints-pack-of-5", product: { handle: "mini-pocket-prints-pack-of-5" }, variantTitle: "Set of 5",
    variant: { selectedOptions: [{ name: "Quantity", value: "Set of 5" }] }, quantity: 2,
    customAttributes: attrs({ "Print 1 copies": "1", "_Print 1 gift": "1", ...photos(1), "Print 2 copies": "1", ...photos(2) }),
  })]));
  assert.deepEqual(items.map((item) => [item.gift, item.quantity, item.photos.length, item.status]), [[true, 1, 5, "waiting"], [false, 1, 5, "waiting"]]);
});

test("a joined line whose notes don't add up is not printed at a guess", () => {
  const items = orderItems(order([line({ quantity: 5, customAttributes: attrs({ "Print 1 copies": "2", "Print 1 Artwork": CDN }) })]));
  assert.equal(items[0].status, "failed");
  assert.match(items[0].error ?? "", /5 of these were ordered but the notes describe 2/);
});
