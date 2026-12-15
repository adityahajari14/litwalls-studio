import { photoFormatFor, setSize } from "@/lib/orders/photo-formats";
import { ORDER_PRODUCTS, type OrderItem, type OrderPhoto } from "@/lib/orders/types";
import { SIZES } from "@/lib/print/sizes";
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
  product: { handle: string } | null;
  variant: { selectedOptions: { name: string; value: string }[] } | null;
  customAttributes: { key: string; value: string | null }[];
};

export type ShopifyOrder = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  tags: string[];
  lines: ShopifyLine[];
};

const ART = "Artwork";
const CROP = "Crop";
const NOTE = "Note";
const GIFT = "_gift";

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

/**
 * The lines on this order that Studio handles, in order.
 *
 * A line counts when it is one of the custom products. A custom line with no
 * photo is kept too and fails with a reason ("no artwork"), because that is an
 * order somebody has to chase rather than one to skip silently.
 */
export function customItems(order: ShopifyOrder): OrderItem[] {
  const items: OrderItem[] = [];

  for (const line of order.lines) {
    const handle = line.product?.handle ?? "";
    const kind = ORDER_PRODUCTS[handle];
    if (!kind) continue;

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

    items.push({
      lineId: line.id,
      title: line.title,
      handle,
      kind,
      sizeId: set ? null : size.id,
      ...(set ? { format: format ?? null, expectedPhotos: expectedPhotos ?? null } : {}),
      sizeLabel: size.label,
      quantity: Math.max(1, line.quantity),
      gift,
      ...(note ? { note } : {}),
      photos: ordered,
      status,
      ...(error ? { error } : {}),
      warnings: noGiftPhotos
        ? ["The customer did not add photos to the free gift, so there is nothing to print for it."]
        : [],
      files: [],
    });
  }

  return items;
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
