import "server-only";

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isShopifyFileUrl } from "@/lib/orders/extract";
import { ensureDir } from "@/lib/pipeline/paths";

/**
 * Fetch a customer's artwork from Shopify Files.
 *
 * The link comes off an order line, which is data, so it is only followed when
 * it points at Shopify's own file host, over https. Nothing else is ever
 * fetched on a line's say-so.
 */

/** The storefront refuses anything over 25 MB; a little room for the largest baked crop. */
const MAX_BYTES = 80 * 1024 * 1024;
const TIMEOUT_MS = 2 * 60_000;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export async function downloadArtwork(
  url: string,
  directory: string,
  stem = "original",
): Promise<{ path: string; bytes: number; ext: string }> {
  if (!isShopifyFileUrl(url)) {
    throw new Error("The artwork link does not point at Shopify Files, so it was not fetched.");
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Shopify returned ${response.status} for the artwork file.`);
  }

  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const ext = EXTENSIONS[type];
  if (!ext) throw new Error(`The artwork file is not a JPG, PNG or WebP (it is ${type || "unknown"}).`);

  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_BYTES) throw new Error("The artwork file is larger than Studio accepts.");

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("The artwork file is empty.");
  if (bytes.length > MAX_BYTES) throw new Error("The artwork file is larger than Studio accepts.");

  await ensureDir(directory);
  const path = join(directory, `${stem}.${ext}`);
  await writeFile(path, bytes);
  return { path, bytes: bytes.length, ext };
}
