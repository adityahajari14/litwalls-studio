import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import sharp from "sharp";

import type { ShopifyLine } from "../src/lib/orders/extract.ts";

/**
 * A print job from start to PDF, against a made-up Google Drive and store.
 *
 * Unlike the store tests this never goes near the real workspace: the modules
 * are loaded after moving into an empty folder, and `fetch` answers from
 * memory, so nothing reaches Drive or Shopify.
 */

const home = process.cwd();
let dir: string;
let jobs: typeof import("../src/lib/orders/process.ts");
let store: typeof import("../src/lib/orders/store.ts");
let jobStore: typeof import("../src/lib/orders/job-store.ts");
let snapshot: typeof import("../src/lib/orders/snapshot.ts");
let sheets: typeof import("../src/lib/orders/sheets.ts");
let extract: typeof import("../src/lib/orders/extract.ts");
let pdf: typeof import("../src/app/api/orders/jobs/[job]/pdf/[paper]/route.ts");
const download = (job: number, paper: string) =>
  pdf.GET(new Request("http://x"), { params: Promise.resolve({ job: String(job), paper }) });

type DriveFile = {
  id: string;
  name: string;
  parents: string[];
  mimeType: string;
  bytes?: Buffer;
  shortcutDetails?: { targetId: string };
};
const drive: DriveFile[] = [];
const photos = new Map<string, Buffer>();
const realFetch = globalThis.fetch;
/** Runs before each photo download, to do something while a job is running. */
let onPhoto: (() => Promise<void>) | null = null;

function driveSearch(q: string): DriveFile[] {
  return drive.filter((file) =>
    q.split(" and ").every((part) => {
      const parent = part.match(/^'(.+)' in parents$/);
      if (parent) return file.parents.includes(parent[1]);
      const name = part.match(/^name = '(.+)'$/);
      if (name) return file.name === name[1];
      const type = part.match(/^mimeType (!?=) '(.+)'$/);
      if (type) return (file.mimeType === type[2]) === (type[1] === "=");
      return true;
    }),
  );
}

async function fakeFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const add = (body: { name: string; parents: string[]; mimeType?: string }) => {
    const file = { id: `f${drive.length + 1}`, mimeType: "application/octet-stream", ...body };
    drive.push(file);
    return file;
  };

  if (url.hostname === "cdn.shopify.com") {
    await onPhoto?.();
    const photo = photos.get(url.pathname);
    return photo
      ? new Response(new Uint8Array(photo), { headers: { "content-type": "image/jpeg" } })
      : new Response("", { status: 404 });
  }
  if (url.pathname === "/upload/drive/v3/files") {
    const file = add(JSON.parse(String(init.body)));
    return new Response("{}", { headers: { location: `https://upload.test/${file.id}` } });
  }
  if (url.hostname === "upload.test") {
    const file = drive.find((entry) => entry.id === url.pathname.slice(1))!;
    file.bytes = Buffer.concat([file.bytes ?? Buffer.alloc(0), Buffer.from(init.body as Uint8Array)]);
    const total = Number(new Headers(init.headers).get("content-range")!.split("/")[1]);
    return file.bytes.length >= total
      ? Response.json({ id: file.id })
      : new Response(null, { status: 308, headers: { range: `bytes=0-${file.bytes.length - 1}` } });
  }
  if (url.pathname === "/drive/v3/files") {
    if (init.method === "POST") return Response.json({ id: add(JSON.parse(String(init.body))).id });
    return Response.json({
      files: driveSearch(url.searchParams.get("q") ?? "").map((file) => ({
        id: file.id,
        name: file.name,
        size: String(file.bytes?.length ?? 0),
        shortcutDetails: file.shortcutDetails,
      })),
    });
  }
  const one = url.pathname.match(/^\/drive\/v3\/files\/(.+)$/);
  if (one) {
    const file = drive.find((entry) => entry.id === one[1]);
    if (!file) return Response.json({ error: { message: "not found" } }, { status: 404 });
    if (url.searchParams.get("alt") === "media") return new Response(new Uint8Array(file.bytes!));
    return Response.json({ name: file.name, size: String(file.bytes?.length ?? 0) });
  }
  throw new Error(`Unexpected request: ${url}`);
}

const image = (width: number, height: number, format: "png" | "jpeg") =>
  sharp({ create: { width, height, channels: 3, background: { r: 180, g: 60, b: 40 } } })
    [format]()
    .toBuffer();

let nextId = 7_000_000_000;

async function addOrder(name: string, lines: Partial<ShopifyLine>[], over: object = {}): Promise<string> {
  const id = String((nextId += 1));
  const items = extract.orderItems({
    id: `gid://shopify/Order/${id}`,
    name,
    createdAt: new Date(1_790_000_000_000 + nextId).toISOString(),
    cancelledAt: null,
    tags: [],
    lines: lines.map((line, index) => ({
      id: `gid://shopify/LineItem/${id}${index}`,
      title: "Poster",
      variantTitle: null,
      quantity: 1,
      product: null,
      variant: null,
      customAttributes: [],
      ...line,
    })),
  });
  await store.writeOrder({
    id,
    name,
    createdAt: new Date(1_790_000_000_000 + nextId).toISOString(),
    items,
    status: jobs.initialStatus(items),
    markedInShopify: false,
    seenAt: 1,
    updatedAt: 1,
    ...over,
  });
  return id;
}

const size = (value: string) => ({ selectedOptions: [{ name: "Size", value }] });
const catalogue = (folder: string, value: string, quantity = 1): Partial<ShopifyLine> => ({
  title: "Ferrari F1 #37 | F1 Posters",
  quantity,
  product: { handle: "ferrari", driveFolder: { value: `https://drive.google.com/drive/folders/${folder}` }, tags: [] },
  variant: size(value),
});
const custom = (value: string, photo?: string): Partial<ShopifyLine> => ({
  title: "Custom Poster",
  product: { handle: "custom-poster" },
  variant: size(value),
  customAttributes: photo ? [{ key: "Artwork", value: `https://cdn.shopify.com/${photo}` }] : [],
});
const minis = (count: number): Partial<ShopifyLine> => ({
  title: "Mini Pocket Prints",
  product: { handle: "mini-pocket-prints-pack-of-5" },
  variant: { selectedOptions: [{ name: "Quantity", value: `Set of ${count}` }] },
  customAttributes: Array.from({ length: count }, (_, i) => ({
    key: i === 0 ? "Artwork" : `Artwork ${i + 1}`,
    value: "https://cdn.shopify.com/small.jpg",
  })),
});

async function idle(number: number) {
  for (let tries = 0; tries < 1200; tries += 1) {
    if (!jobs.jobWork(number)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the job never finished");
}

async function started(orderIds: string[]): Promise<number> {
  const result = await jobs.createPrintJob(orderIds);
  if (!result.ok) throw new Error(result.error);
  return result.number;
}

const view = async (number: number) =>
  (await snapshot.ordersSnapshot()).jobs.find((job) => job.number === number)!;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "studio-jobs-"));
  process.chdir(dir);
  process.env.STUDIO_ORDERS_DRY_RUN = "1";
  process.env.GOOGLE_DRIVE_ORDERS_FOLDER_ID = "orders-root";
  await mkdir("workspace");
  await writeFile(
    "workspace/drive-token.json",
    JSON.stringify({ refreshToken: "r", accessToken: "a", expiresAt: Date.now() + 9e8 }),
  );

  jobs = await import("../src/lib/orders/process.ts");
  store = await import("../src/lib/orders/store.ts");
  jobStore = await import("../src/lib/orders/job-store.ts");
  snapshot = await import("../src/lib/orders/snapshot.ts");
  sheets = await import("../src/lib/orders/sheets.ts");
  extract = await import("../src/lib/orders/extract.ts");
  pdf = await import("../src/app/api/orders/jobs/[job]/pdf/[paper]/route.ts");
  assert.ok(jobStore.PRINT_JOBS_DIR.startsWith(process.cwd()), "must not use the real workspace");

  globalThis.fetch = fakeFetch as typeof fetch;
  photos.set("/a4.jpg", await image(2480, 3508, "jpeg"));
  photos.set("/small.jpg", await image(800, 1000, "jpeg"));

  const put = async (folder: string, name: string, width: number, height: number) =>
    drive.push({
      id: `src-${folder}-${name}`,
      name,
      parents: [folder],
      mimeType: "image/png",
      bytes: await image(width, height, "png"),
    });
  await put("whole", "A4.png", 2480, 3508);
  await put("whole", "A5.png", 1748, 2480);
  await put("split", "13x19-p1.png", 3125, 4625);
  await put("split", "13x19-p2.png", 3125, 4625);
  await put("split", "13x19-p3.png", 3125, 4625);
  await put("wrong", "A4.png", 3000, 3000);
  await put("old", "13x19.png", 3250, 4750);
});

after(async () => {
  globalThis.fetch = realFetch;
  process.chdir(home);
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
  onPhoto = null;
});

test("three orders become one job, one set of sheets and a PDF per paper", async () => {
  const a = await addOrder("#1013", [catalogue("whole", "A4", 2), minis(5)]);
  const b = await addOrder("#1014", [custom("A4", "a4.jpg"), catalogue("whole", "A5", 2)]);
  const c = await addOrder("#1015", [catalogue("split", '13" × 19"')]);

  const number = await started([a, b, c]);
  await idle(number);

  const ready = await view(number);
  assert.equal(ready.state, "ready", JSON.stringify(ready.orders.map((order) => order.items)));
  assert.equal(ready.prepared, 5);
  // 5 minis; 3 A4 and 2 A5 on two sheets; three 13 × 19 panels.
  assert.deepEqual(
    ready.sheets.map((sheet) => `${sheet.paper}: ${sheet.contents}`).sort(),
    [
      "12x18: 5 × Mini Pocket 2.5″ × 3.5″",
      '13x19: 1 × 13" × 19" split panel',
      '13x19: 1 × 13" × 19" split panel',
      '13x19: 1 × 13" × 19" split panel',
      "13x19: 1 × A4, 2 × A5",
      "13x19: 2 × A4",
    ].sort(),
  );
  // An order's own files still go to its folder in Drive.
  const folder = drive.find((file) => file.name === "#1014")!;
  assert.equal(drive.filter((file) => file.parents.includes(folder.id)).length, 2);

  // The preview is there before the sheets are, and there is no PDF yet.
  const planned = await sheets.sheetPreview((await jobStore.readPrintJob(number))!, 0);
  assert.equal((await sharp(planned!).metadata()).width, 690);
  assert.equal((await download(number, "13x19")).status, 409);

  const before = drive.length;
  assert.deepEqual(await jobs.requestSheets(number), { ok: true, number });
  await idle(number);

  const done = await view(number);
  assert.equal(done.state, "done");
  assert.deepEqual(done.sheets.map((sheet) => sheet.contents), ready.sheets.map((sheet) => sheet.contents));
  assert.equal(drive.length, before, "sheets do not go to Drive");
  for (const id of [a, b, c]) assert.equal((await store.readOrder(id))!.status, "done");

  const files = jobStore.printJobFiles(number);
  assert.deepEqual((await readdir(files)).sort(), ["Litwalls job 0001 - 12x18.pdf", "Litwalls job 0001 - 13x19.pdf"]);
  assert.deepEqual(done.pdfs.map(({ paper, pages }) => [paper, pages]), [["12x18", 1], ["13x19", 5]]);
  assert.deepEqual(done.sheets.map(({ paper, page }) => `${paper} ${page}`), [
    "12x18 1", "13x19 1", "13x19 2", "13x19 3", "13x19 4", "13x19 5",
  ]);
  // Printed, so the pool is empty again.
  const left = (await readdir("workspace/print-pool", { recursive: true })).filter((name) => /\.(png|jpg)$/.test(name));
  assert.deepEqual(left, []);

  const response = await download(number, "13x19");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition")!, /Litwalls job 0001 - 13x19\.pdf/);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(String(bytes.length), response.headers.get("content-length"));
  const text = bytes.toString("latin1");
  assert.equal(text.match(/\/MediaBox \[0 0 936 1368\]/g)!.length, 5);
  // The 13 × 19 panels keep their own 3125 × 4625 pixels.
  assert.equal(text.match(/\/Width 3125 \/Height 4625/g)!.length, 3);
  assert.equal((await download(number, "../13x19")).status, 404);

  // A finished job is finished.
  assert.equal((await jobs.cancelPrintJob(number)).ok, false);
  assert.equal((await jobs.requestSheets(number)).ok, false);
  assert.equal((await jobs.createPrintJob([a])).ok, false);
});

test("No border goes from the order line to the sheet and the PDF's page list", async () => {
  const noBorder = { key: "Border", value: "No border" };
  const plain = custom("A4", "a4.jpg");
  const id = await addOrder("#1016", [
    { ...plain, customAttributes: [...plain.customAttributes!, noBorder] },
    { ...catalogue("whole", "A4"), customAttributes: [{ key: "Border", value: "White border" }] },
    { ...catalogue("old", '13" × 19"'), customAttributes: [noBorder] },
  ]);
  const number = await started([id]);
  await idle(number);

  const ready = await view(number);
  assert.equal(ready.state, "ready", JSON.stringify(ready.orders[0].items));
  assert.deepEqual(ready.orders[0].items.map((item) => item.borderless), [true, false, true]);
  assert.deepEqual(ready.sheets.map((sheet) => sheet.contents).sort(), [
    '1 × 13" × 19" no border',
    "1 × A4, 1 × A4 no border",
  ]);

  assert.deepEqual(await jobs.requestSheets(number), { ok: true, number });
  await idle(number);
  assert.equal((await view(number)).state, "done");
  await jobs.deletePrintJob(number);
});

test("two quick presses cannot put an order in two jobs", async () => {
  const id = await addOrder("#1020", [catalogue("whole", "A4")]);
  const results = await Promise.all([jobs.createPrintJob([id]), jobs.createPrintJob([id])]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const refused = results.find((result) => !result.ok) as { error: string };
  assert.match(refused.error, /#1020 is already in a job/);
  const [made] = results.filter((result) => result.ok) as { number: number }[];
  await idle(made.number);
});

test("a failed order stops the sheets until it is taken out, and can be started again", async () => {
  const good = await addOrder("#1030", [catalogue("whole", "A4")]);
  const bad = await addOrder("#1031", [catalogue("whole", "A4"), catalogue("wrong", "A4")]);
  const number = await started([good, bad]);
  await idle(number);

  assert.equal((await view(number)).state, "attention");
  const refused = await jobs.requestSheets(number);
  assert.ok(!refused.ok && /#1031 is not ready/.test(refused.error));
  const failed = (await store.readOrder(bad))!.items[1];
  assert.match(failed.error ?? "", /not the shape of A4/);

  assert.ok((await jobs.removeFromPrintJob(number, bad)).ok);
  assert.equal((await view(number)).state, "ready");
  const { newOrders } = await snapshot.ordersSnapshot();
  assert.ok(newOrders.some((order) => order.id === bad));
  // What was already made for it is kept.
  assert.equal((await store.readOrder(bad))!.items[0].status, "pooled");

  assert.ok((await jobs.requestSheets(number)).ok);
  await idle(number);
  assert.equal((await view(number)).state, "done");
  // The order that was taken out keeps its prints: they are not on any sheet.
  const kept = (await store.readOrder(bad))!.items[0].prints![0];
  assert.ok(existsSync(join("workspace/print-pool", kept.file)));
});

test("an order can be printed without an item that can never be made", async () => {
  const id = await addOrder("#1040", [catalogue("whole", "A4"), custom("A4")]);
  const number = await started([id]);
  await idle(number);
  assert.equal((await view(number)).state, "attention");

  const line = (await store.readOrder(id))!.items[1].lineId;
  assert.ok((await jobs.skipItem(number, id, line)).ok);
  await idle(number);
  const ready = await view(number);
  assert.equal(ready.state, "ready");
  assert.equal(ready.sheets.length, 1);
  assert.match(ready.orders[0].items[1].leftOut ?? "", /no artwork/);

  // The choice was this job's: out of it, the item is a problem again.
  assert.ok((await jobs.cancelPrintJob(number)).ok);
  const back = (await store.readOrder(id))!.items[1];
  assert.equal(back.status, "failed");
  assert.match(back.error ?? "", /no artwork/);
  assert.equal(back.leftOut, undefined);
});

test("the only thing in an order cannot be left out", async () => {
  const id = await addOrder("#1041", [custom("A4")]);
  const number = await started([id]);
  await idle(number);

  const line = (await store.readOrder(id))!.items[0].lineId;
  const refused = await jobs.skipItem(number, id, line);
  assert.ok(!refused.ok && /nothing else to print/.test(refused.error));
  assert.equal((await store.readOrder(id))!.items[0].status, "failed");
  assert.ok((await jobs.cancelPrintJob(number)).ok);
});

test("cancelling a running job sends every order back, and the next job starts clean", async () => {
  const first = await addOrder("#1050", [catalogue("whole", "A4"), minis(5)]);
  const second = await addOrder("#1051", [catalogue("whole", "A4")]);
  const pressed: { ok: boolean }[] = [];
  let number = 0;
  onPhoto = async () => {
    onPhoto = null;
    pressed.push(await jobs.cancelPrintJob(number));
  };
  number = await started([first, second]);
  await idle(number);

  assert.deepEqual(pressed.map((result) => result.ok), [true]);
  const now = await snapshot.ordersSnapshot();
  assert.ok(!now.jobs.some((job) => job.number === number));
  for (const id of [first, second]) {
    const order = now.newOrders.find((entry) => entry.id === id)!;
    assert.equal(order.status, "waiting");
    assert.equal(order.active, false);
  }
  assert.equal((await store.readOrder(first))!.items[0].status, "pooled");
  assert.equal((await store.readOrder(second))!.items[0].status, "waiting", "the second was never started");

  const again = await started([first, second]);
  assert.equal(again, number + 1, "a cancelled job's number is not used again");
  await idle(again);
  assert.equal((await view(again)).state, "ready");
});

test("orders can be added while a job runs, and until its sheets are made", async () => {
  const first = await addOrder("#1060", [minis(5)]);
  const during = await addOrder("#1061", [catalogue("whole", "A4")]);
  const later = await addOrder("#1062", [catalogue("whole", "A4")]);
  let number = 0;
  onPhoto = async () => {
    onPhoto = null;
    assert.ok((await jobs.addToPrintJob(number, [during])).ok);
  };
  number = await started([first]);
  await idle(number);
  assert.equal((await view(number)).orders.length, 2);
  assert.equal((await view(number)).state, "ready");

  assert.ok((await jobs.addToPrintJob(number, [later])).ok);
  await idle(number);
  // The two A4 share a sheet.
  assert.equal((await view(number)).sheets.length, 2);

  assert.ok((await jobs.requestSheets(number)).ok);
  await idle(number);
  const late = await addOrder("#1063", [catalogue("whole", "A4")]);
  assert.equal((await jobs.addToPrintJob(number, [late])).ok, false);
});

test("a job cut off by closing Studio says so and carries on", async () => {
  const id = await addOrder("#1070", [catalogue("whole", "A4")], { status: "processing", activity: "x" });
  await jobStore.withPrintJobs(() =>
    jobStore.writePrintJob({ number: 500, createdAt: new Date().toISOString(), orderIds: [id] }),
  );
  assert.equal((await view(500)).state, "stopped");
  assert.ok((await jobs.resumePrintJob(500)).ok);
  await idle(500);
  assert.equal((await view(500)).state, "ready");
});

test("when Shopify cannot be told, the PDF is still there and Retry does not redraw", async () => {
  const id = await addOrder("#1080", [catalogue("old", '13" × 19"')]);
  const number = await started([id]);
  await idle(number);
  // An older file, a little off the shape: trimmed, and said so.
  assert.match((await store.readOrder(id))!.items[0].warnings[0], /edges were trimmed/);

  delete process.env.STUDIO_ORDERS_DRY_RUN;
  try {
    assert.ok((await jobs.requestSheets(number)).ok);
    await idle(number);
  } finally {
    process.env.STUDIO_ORDERS_DRY_RUN = "1";
  }
  const stuck = await view(number);
  assert.equal(stuck.state, "attention");
  assert.ok(stuck.sheetsAt);
  const response = await download(number, "13x19");
  assert.equal(response.status, 200);
  await response.body?.cancel();

  assert.ok((await jobs.resumePrintJob(number)).ok);
  await idle(number);
  const done = await view(number);
  assert.equal(done.state, "done");
  assert.equal(done.sheetsAt, stuck.sheetsAt);
});

test("a deleted job's orders can be printed again from the start", async () => {
  const id = await addOrder("#1100", [catalogue("whole", "A4"), minis(5), custom("A4")]);
  const number = await started([id]);
  await idle(number);
  assert.equal((await jobs.deletePrintJob(number)).ok, false, "a job without sheets is cancelled, not deleted");
  assert.ok((await jobs.skipItem(number, id, (await store.readOrder(id))!.items[2].lineId)).ok);
  await idle(number);
  assert.ok((await jobs.requestSheets(number)).ok);
  await idle(number);
  assert.equal((await store.readOrder(id))!.markedInShopify, true);
  const onDrive = drive.length;

  assert.deepEqual(await jobs.deletePrintJob(number), { ok: true, number });
  assert.ok(!existsSync(jobStore.printJobFiles(number)));
  assert.ok(!existsSync(jobStore.printJobPreviews(number)));
  assert.equal((await download(number, "13x19")).status, 404);
  const now = await snapshot.ordersSnapshot();
  assert.ok(!now.jobs.some((job) => job.number === number));
  assert.ok(now.newOrders.some((order) => order.id === id));
  // The item that was left out is a problem again; the rest start over.
  assert.deepEqual((await store.readOrder(id))!.items.map((item) => item.status), ["waiting", "waiting", "failed"]);
  assert.equal((await jobs.deletePrintJob(number)).ok, false);

  const again = await started([id]);
  assert.equal(again, number + 1);
  await idle(again);
  assert.ok((await jobs.skipItem(again, id, (await store.readOrder(id))!.items[2].lineId)).ok);
  await idle(again);
  assert.ok((await jobs.requestSheets(again)).ok);
  await idle(again);
  const done = await view(again);
  assert.equal(done.state, "done");
  assert.deepEqual(done.pdfs.map(({ paper, pages }) => [paper, pages]), [["12x18", 1], ["13x19", 1]]);
  assert.deepEqual(drive.slice(onDrive).map((file) => file.name), [], "nothing is uploaded twice");
});

test("an order tagged as ready in Shopify leaves New orders at the next check", async () => {
  // Sent back by deleting its job, which leaves the tag on in Shopify.
  const deleted = await addOrder("#1120", [catalogue("whole", "A4")]);
  const old = await started([deleted]);
  await idle(old);
  assert.ok((await jobs.requestSheets(old)).ok);
  await idle(old);
  assert.ok((await jobs.deletePrintJob(old)).ok);

  // Prepared once, then taken out of its job by cancelling it.
  const tagged = await addOrder("#1121", [catalogue("whole", "A4"), custom("A4")]);
  const cancelled = await started([tagged]);
  await idle(cancelled);
  assert.ok((await jobs.cancelPrintJob(cancelled)).ok);
  const print = join("workspace/print-pool", (await store.readOrder(tagged))!.items[0].prints![0].file);
  assert.ok(existsSync(print));

  const plain = await addOrder("#1122", [catalogue("whole", "A4")]);
  const gone = await addOrder("#1123", [catalogue("whole", "A4")]);
  const raced = await addOrder("#1124", [catalogue("whole", "A4")]);
  const inJob = await addOrder("#1125", [catalogue("whole", "A4")]);
  const number = await started([inJob]);
  await idle(number);

  const asked: string[] = [];
  let racedJob = 0;
  const env = { ...process.env };
  process.env.SHOPIFY_STORE_DOMAIN = "shop.test";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "t";
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (new URL(String(input)).hostname !== "shop.test") return fakeFetch(input, init);
    const { query, variables } = JSON.parse(String(init.body));
    assert.doesNotMatch(query, /mutation/);
    if (!variables.ids) {
      return Response.json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } });
    }
    asked.push(...variables.ids);
    // Someone presses Start job while Shopify is answering.
    racedJob ||= await started([raced]);
    return Response.json({
      data: {
        nodes: variables.ids.map((id: string) =>
          id.endsWith(gone) ? null : { id, tags: id.endsWith(plain) ? ["vip"] : ["vip", "Print-Files-Ready"] },
        ),
      },
    });
  }) as typeof fetch;

  try {
    // Orders left over from the tests above are tagged too.
    assert.ok((await jobs.checkNewOrders()).removed >= 1);
    await idle(racedJob);
    const asks = asked.length;
    assert.equal((await jobs.checkNewOrders()).removed, 0);
    assert.ok(asked.length > asks, "the untagged ones are asked about again");
  } finally {
    globalThis.fetch = fakeFetch as typeof fetch;
    for (const key of ["SHOPIFY_STORE_DOMAIN", "SHOPIFY_ADMIN_ACCESS_TOKEN"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  }

  const now = await snapshot.ordersSnapshot();
  const waiting = now.newOrders.map((order) => order.id);
  for (const id of [deleted, tagged]) {
    assert.ok(!waiting.includes(id));
    assert.ok(now.earlier.some((order) => order.id === id));
  }
  for (const id of [plain, gone]) assert.ok(waiting.includes(id));

  const order = (await store.readOrder(tagged))!;
  assert.equal(order.markedInShopify, true);
  assert.deepEqual(order.items.map((item) => [item.status, item.error]), [["done", undefined], ["done", undefined]]);
  assert.ok(!existsSync(print), "its print is not kept for a sheet");
  assert.equal((await jobs.createPrintJob([tagged])).ok, false);

  // In a job, before the check or since: the job goes on.
  assert.equal((await view(number)).state, "ready");
  assert.equal((await view(racedJob)).state, "ready");
  assert.ok(!asked.some((id) => id.endsWith(inJob)));
});

test("a job from before PDFs has none to download, and can be deleted", async () => {
  const id = await addOrder("#1110", [catalogue("whole", "A4")], { status: "done", markedInShopify: true });
  const order = (await store.readOrder(id))!;
  Object.assign(order.items[0], { status: "done", prints: [{ index: 0, piece: "A4", file: "A4/x.png", copies: 1, sheeted: 1 }] });
  await store.writeOrder(order);
  await jobStore.withPrintJobs(() =>
    jobStore.writePrintJob({
      number: 600,
      createdAt: new Date().toISOString(),
      orderIds: [id],
      sheets: [{ paper: "13x19", contents: "1 × A4", orders: ["#1110"] }],
      sheetsAt: new Date().toISOString(),
    }),
  );
  assert.deepEqual((await view(600)).pdfs, []);
  assert.equal((await download(600, "13x19")).status, 404);
  assert.ok((await jobs.deletePrintJob(600)).ok);
  assert.equal((await store.readOrder(id))!.items[0].status, "waiting");
});

test("an order Shopify already has as ready only gets its shortcuts, and no sheet", async () => {
  const id = await addOrder("#1090", [catalogue("whole", "A4")], { markedInShopify: true });
  await jobs.processOrder(id);
  const order = (await store.readOrder(id))!;
  assert.equal(order.status, "done");
  assert.equal(order.items[0].prints, undefined);
});
