import { photoFormatFor, setSize } from "@/lib/orders/photo-formats";
import { ORDER_PRODUCTS, type OrderItem, type OrderPhoto } from "@/lib/orders/types";
import { SIZES } from "@/lib/print/sizes";
import { SPLIT_TAG } from "@/lib/print/tags";
import type { SizeId } from "@/lib/print/types";

/**
 * Reads an order from Shopify's Admin API and finds the lines Studio prepares.
 * Pure — no network, no disk — so it is tested against real-shaped data.
 *
 * Only what is needed is read: no customer name, address or contact details
 * ever reach Studio. The order's number and its lines are enough to print.
 */

export type ShopifyLine = {
  id: string;
  title: string;
  variantTitle: string | null;
  quantity: number;
  product: {
    handle: string;
    /** The product's custom.drive_folder metafield: where its print files are. */
    driveFolder?: { value: string } | null;
    tags?: string[];
  } | null;
  variant: { selectedOptions: { name: string; value: string }[] } | null;
  customAttributes: { key: string; value: string | null }[];
};

export type ShopifyOrder = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  /** Shipped already, so nothing is left to print. */
  fulfilled?: boolean;
  tags: string[];
  lines: ShopifyLine[];
};

const ART = "Artwork";
const CROP = "Crop";
const NOTE = "Note";
const GIFT = "_gift";

/**
 * The storefront's border choice on a single poster, mirrored from its
 * `src/lib/poster-border.ts` (see `scripts/check-drift.mjs`). Only "No border"
 * changes anything: an order from before the choice says nothing, and those
 * were all printed with one.
 */
export const BORDER_ATTRIBUTE = "Border";
export const NO_BORDER = "No border";

function wantsNoBorder(line: ShopifyLine): boolean {
  return line.customAttributes.some(
    ({ key, value }) =>
      key === BORDER_ATTRIBUTE && value?.trim().toLowerCase() === NO_BORDER.toLowerCase(),
  );
}

/**
 * The storefront joins several cart lines of one size into one order line when
 * Razorpay would otherwise over-discount them, and writes what each was as
 * "Print 1 copies", "Print 1 Artwork", "Print 2 copies", "Print 2 Border" …
 * Mirrored from its `src/lib/joined-lines.ts` (see `scripts/check-drift.mjs`).
 */
export const JOINED_PREFIX = "Print";
export const JOINED_COPIES = "copies";

/** `problem` is set when the notes on a joined line don't add up. */
type SeparateLine = ShopifyLine & { problem?: string };

/** "Print 2 Border" → [2, "Border"], "_Print 1 gift" → [1, "_gift"], else null. */
function joinedKey(key: string): [number, string] | null {
  const match = key.match(new RegExp(`^(_?)${JOINED_PREFIX} (\\d+) (.+)$`));
  return match ? [Number(match[2]), match[1] + match[3]] : null;
}

/**
 * The order's lines with joined ones taken apart again, so everything after
 * this sees one line per design, as it was in the cart.
 *
 * Razorpay may put the free copies of a joined line on a line of their own,
 * with the same notes. Those are counted together first: the notes describe
 * all the copies, and reading them on each line would print everything twice.
 */
function separateLines(lines: ShopifyLine[]): SeparateLine[] {
  const groups: { line: ShopifyLine; ordered: number; notes: string | null }[] = [];

  for (const line of lines) {
    const own = line.customAttributes.filter(({ key }) => joinedKey(key));
    const notes = own.length === 0 ? null : JSON.stringify([
      line.product?.handle,
      line.variantTitle,
      own.map(({ key, value }) => [key, value]).sort(),
    ]);
    const same = notes && groups.find((group) => group.notes === notes);
    if (same) same.ordered += line.quantity;
    else groups.push({ line, ordered: line.quantity, notes });
  }

  return groups.flatMap(({ line, ordered, notes }) => {
    if (!notes) return [line];

    const parts = new Map<number, ShopifyLine["customAttributes"]>();
    for (const { key, value } of line.customAttributes) {
      const read = joinedKey(key);
      if (read) parts.set(read[0], [...(parts.get(read[0]) ?? []), { key: read[1], value }]);
    }
    const separate = [...parts].sort(([a], [b]) => a - b).map(([number, attributes]) => ({
      ...line,
      id: `${line.id}#${number}`,
      quantity: Number(attributes.find(({ key }) => key === JOINED_COPIES)?.value) || 0,
      customAttributes: attributes.filter(({ key }) => key !== JOINED_COPIES),
    }));

    // The count is the check that no note was lost on the way.
    const noted = separate.reduce((sum, part) => sum + part.quantity, 0);
    if (noted === ordered && separate.every((part) => part.quantity > 0)) return separate;
    const problem = `${ordered} of these were ordered but the notes describe ${noted}. Check this line in Shopify.`;
    return separate.map((part) => ({ ...part, problem }));
  });
}

/** "Artwork" → 0, "Artwork 3" → 2, anything else → null. */
export function photoIndex(key: string, name: string): number | null {
  if (key === name) return 0;
  const match = key.match(/ (\d+)$/);
  return match && key === `${name} ${match[1]}` ? Number(match[1]) - 1 : null;
}

/** The numeric part of a Shopify gid: "gid://shopify/Order/123" → "123". */
export function numericId(gid: string): string {
  return gid.split("/").pop() ?? gid;
}

/**
 * Maps the size Shopify shows to Studio's size id. Null for anything that is
 * not a size Studio prints, so an unexpected variant fails loudly instead of
 * being printed at the wrong size.
 */
export function sizeIdFromLabel(label: string | null | undefined): SizeId | null {
  const text = label?.trim();
  if (!text) return null;

  const direct = SIZES.find(
    (size) => size.id.toLowerCase() === text.toLowerCase() || size.label === text,
  );
  if (direct) return direct.id;

  // "A4 / Set of 5" style variant titles.
  const part = text.split("/").map((piece) => piece.trim());
  for (const piece of part) {
    const found = SIZES.find((size) => size.id.toLowerCase() === piece.toLowerCase());
    if (found) return found.id;
  }
  return null;
}

/** The size the customer picked on a poster or split line. */
function sizeOf(line: ShopifyLine): { label: string; id: SizeId | null } {
  const option = line.variant?.selectedOptions.find((entry) => entry.name === "Size");
  const label = option?.value ?? line.variantTitle ?? "";
  return { label, id: sizeIdFromLabel(option?.value) ?? sizeIdFromLabel(line.variantTitle) };
}

/** The folder id in a Drive folder link, or null if it isn't one. */
export function driveFolderId(link: string | null | undefined): string | null {
  return link?.match(/\/folders\/([A-Za-z0-9_-]+)/)?.[1] ?? null;
}

/**
 * A poster from the catalogue. Its print files were made when it was
 * published and sit in its own Drive folder, so there is nothing to prepare,
 * only the right size to point at. Anything that stops that fails with a
 * reason, so the order isn't marked ready with a print missing.
 */
function catalogueItem(line: ShopifyLine): OrderItem {
  const folderId = driveFolderId(line.product?.driveFolder?.value);
  const size = sizeOf(line);
  const error = !line.product
    ? "This product is no longer in the store, so its print files can't be found."
    : !folderId
      ? "This product has no Drive folder link (custom.drive_folder), so its print files can't be found."
      : !size.id
        ? `Could not tell which size was bought ("${size.label || "none"}").`
        : undefined;

  return {
    lineId: line.id,
    title: line.title,
    handle: line.product?.handle ?? "",
    kind: "catalogue",
    sizeId: size.id,
    sizeLabel: size.label,
    quantity: Math.max(1, line.quantity),
    ...(wantsNoBorder(line) ? { borderless: true } : {}),
    gift: false,
    photos: [],
    status: error ? "failed" : "waiting",
    ...(error ? { error } : {}),
    warnings: [],
    files: [],
    ...(folderId ? { printFolderId: folderId } : {}),
    ...(line.product?.tags ? { split: line.product.tags.includes(SPLIT_TAG) } : {}),
  };
}

/**
 * Every line on this order, in order, as something Studio files.
 *
 * Custom products are prepared from the customer's photos. A custom line with
 * no photo is kept too and fails with a reason ("no artwork"), because that is
 * an order somebody has to chase rather than one to skip silently. Everything
 * else is a catalogue poster (see catalogueItem).
 */
export function orderItems(order: ShopifyOrder): OrderItem[] {
  return separateLines(order.lines).map((line) => {
    const item = lineItem(line);
    return line.problem ? { ...item, status: "failed", error: line.problem } : item;
  });
}

function lineItem(line: ShopifyLine): OrderItem {
  const handle = line.product?.handle ?? "";
  const kind = ORDER_PRODUCTS[handle];
  if (!kind) return catalogueItem(line);

  const photos: OrderPhoto[] = [];
  const crops = new Map<number, string>();
  let note: string | undefined;
  let gift = false;

  for (const { key, value } of line.customAttributes) {
    if (key === GIFT) gift = true;
    if (key === NOTE && value?.trim()) note = value.trim();
    if (!value) continue;

    const art = photoIndex(key, ART);
    if (art !== null) photos[art] = { index: art, url: value.trim() };
    const crop = photoIndex(key, CROP);
    if (crop !== null) crops.set(crop, value);
  }

  const ordered = photos
    .filter((photo): photo is OrderPhoto => Boolean(photo))
    .map((photo) => ({
      ...photo,
      ...(crops.has(photo.index) ? { crop: crops.get(photo.index) } : {}),
    }));

  const size = sizeOf(line);
  const missing = ordered.length === 0;

  // A photo set is a bordered print per photo, put on a sheet with others.
  // Its print is told by the product and the size, not by an A-series size.
  const set = kind === "photo-set";
  const format = set ? photoFormatFor(handle, size.label) : undefined;
  const expectedPhotos = set
    ? setSize(line.variant?.selectedOptions.find((entry) => entry.name === "Quantity")?.value)
    : undefined;

  // The free-gift pack goes the same way as a paid set. If the customer never
  // added photos to it there is simply nothing to print, which is not a
  // problem to chase: it is noted and the line counts as done.
  const noGiftPhotos = gift && set && missing;
  const unknownFormat = set && !missing && !format;
  const status: OrderItem["status"] = noGiftPhotos
    ? "done"
    : missing || unknownFormat
      ? "failed"
      : "waiting";
  const error = noGiftPhotos
    ? undefined
    : missing
      ? "This line has no artwork attached."
      : unknownFormat
        ? `Could not tell which print was bought ("${size.label || "none"}").`
        : undefined;

  return {
    lineId: line.id,
    title: line.title,
    handle,
    kind,
    sizeId: set ? null : size.id,
    ...(set ? { format: format ?? null, expectedPhotos: expectedPhotos ?? null } : {}),
    sizeLabel: size.label,
    quantity: Math.max(1, line.quantity),
    ...(kind === "poster" && wantsNoBorder(line) ? { borderless: true } : {}),
    gift,
    ...(note ? { note } : {}),
    photos: ordered,
    status,
    ...(error ? { error } : {}),
    warnings: noGiftPhotos
      ? ["The customer did not add photos to the free gift, so there is nothing to print for it."]
      : [],
    files: [],
  };
}

/**
 * The print files for one size among a poster folder's file names: "A4.png",
 * or a split's panels "A4-p1.png" … (a folder can hold either, or both).
 */
export function printFileNames(names: string[], sizeId: SizeId): string[] {
  const pattern = new RegExp(`^${sizeId}(-p\\d+)?\\.png$`, "i");
  return names.filter((name) => pattern.test(name)).sort();
}

/**
 * Which of a size's files to print. A folder normally holds the whole poster or
 * its three panels; one that holds both needs to be told which was bought.
 * Null when that is not known, so nothing is printed at a guess.
 */
export function printFilesFor(names: string[], sizeId: SizeId, split?: boolean): string[] | null {
  const all = printFileNames(names, sizeId);
  const panels = all.filter((name) => panelOf(name) !== null);
  const whole = all.filter((name) => panelOf(name) === null);
  if (panels.length === 0 || whole.length === 0) return all;
  return split === undefined ? null : split ? panels : whole;
}

/** "A4-p2.png" → 1, "A4.png" → null. */
export function panelOf(name: string): number | null {
  const match = name.match(/-p(\d+)\.png$/i);
  return match ? Number(match[1]) - 1 : null;
}

/** The Shopify hosts a customer's artwork can legitimately come from. */
export function isShopifyFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(^|\.)(shopify\.com|myshopify\.com|shopifycdn\.com)$/.test(url.hostname);
  } catch {
    return false;
  }
}
