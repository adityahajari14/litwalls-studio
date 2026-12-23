import "server-only";

import type { StudioOrder } from "@/lib/orders/types";
import { admin } from "@/lib/shopify/admin";
import { FILES_API_VERSION } from "@/lib/shopify/env";
import { ShopifyError } from "@/lib/shopify/storefront";

/**
 * Sorts an order's customer uploads in Shopify's Content → Files.
 *
 * The storefront saves each upload into `Customer uploads/<product>` as it is
 * made, before anyone knows whether it will be ordered. Once Studio has the
 * order, its files move on to `Customer uploads/Orders/Order 1011`, so an
 * order's photos can be found by its number.
 *
 * Moving a file keeps its cdn.shopify.com address, which the order's lines
 * hold, so nothing that points at it breaks. Files are never renamed.
 *
 * Needs `read_files` and `write_files` on the Admin token, and Admin API
 * 2027-01, where folders first exist.
 */

const ROOT = "public";
const ORDERS_PATH = ["Customer uploads", "Orders"];

type UserError = { code?: string | null; message: string };

const FILE_CREATE = /* GraphQL */ `
  mutation StudioFolderCreate($files: [FileCreateInput!]!) {
    fileCreate(files: $files) {
      userErrors {
        code
        message
      }
    }
  }
`;

const FILES_QUERY = /* GraphQL */ `
  query StudioUploads($query: String!, $after: String) {
    files(first: 100, after: $after, query: $query) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        path
        ... on MediaImage {
          image {
            url
          }
        }
        ... on GenericFile {
          url
        }
      }
    }
  }
`;

const FILE_UPDATE = /* GraphQL */ `
  mutation StudioFileMove($files: [FileUpdateInput!]!) {
    fileUpdate(files: $files) {
      userErrors {
        code
        message
      }
    }
  }
`;

function files<T>(query: string, variables: Record<string, unknown>) {
  return admin<T>(query, variables, { version: FILES_API_VERSION });
}

/** "#1011" → "Order 1011". Shopify drops "#" from folder names. */
export function orderFolderName(orderName: string): string {
  return `Order ${orderName.replace(/^#/, "").trim()}`;
}

/** Makes each folder of the path that is not there yet. */
async function ensurePath(parts: string[]): Promise<string> {
  let parent = ROOT;
  for (const name of parts) {
    const data = await files<{ fileCreate: { userErrors: UserError[] } }>(FILE_CREATE, {
      files: [
        {
          contentType: "DIRECTORY",
          filename: name,
          parentDirectoryPath: parent,
          duplicateResolutionMode: "RAISE_ERROR",
        },
      ],
    });
    const errors = data.fileCreate.userErrors.filter(
      (error) => error.code !== "FILENAME_ALREADY_EXISTS",
    );
    if (errors.length) {
      throw new ShopifyError(errors.map((error) => error.message).join("; "));
    }
    parent = `${parent}/${name}`;
  }
  return parent;
}

/** A file address without its "?v=…" cache-buster, for comparing. */
export function withoutQuery(url: string): string {
  return url.split("?")[0];
}

/** The file name at the end of a Shopify file address. */
export function fileNameOf(url: string): string | null {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return name || null;
  } catch {
    return null;
  }
}

type FileNode = {
  id: string;
  path: string;
  image?: { url: string } | null;
  url?: string | null;
};

type FilePage = {
  files: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: FileNode[];
  };
};

const UUID_SUFFIX = /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What to search a file's name by. Shopify adds a random "_<uuid>" to a
 * repeated name, and the one in the address differs from the one in the
 * file's name, so only the part before it can be searched for. Cut at the
 * first character the search syntax could read as something else.
 */
export function searchStem(url: string): string | null {
  const name = fileNameOf(url);
  if (!name) return null;
  const stem = name.replace(/\.[^.]+$/, "").replace(UUID_SUFFIX, "");
  return stem.match(/^[A-Za-z0-9._-]+/)?.[0] ?? null;
}

/** Every file matching a search, read until `found` has all of `wanted`. */
async function collect(
  query: string,
  wanted: Set<string>,
  found: Map<string, FileNode>,
  maxPages: number,
): Promise<void> {
  let after: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const data: FilePage = await files<FilePage>(FILES_QUERY, { query, after });
    for (const node of data.files.nodes) {
      const address = withoutQuery(node.image?.url ?? node.url ?? "");
      if (wanted.has(address)) found.set(address, node);
    }
    if ([...wanted].every((url) => found.has(url))) return;
    if (!data.files.pageInfo.hasNextPage) return;
    after = data.files.pageInfo.endCursor;
  }
}

/**
 * The Shopify file behind each address. Looked up by name first, then, for
 * any still missing, among the files made in the two weeks before the order
 * (uploads happen while the cart is filled).
 */
async function filesFor(urls: string[], placedAt: string): Promise<Map<string, FileNode>> {
  const wanted = new Set(urls.map(withoutQuery));
  const found = new Map<string, FileNode>();

  for (const url of urls) {
    const stem = searchStem(url);
    if (stem && !found.has(withoutQuery(url))) {
      await collect(`filename:${stem}*`, wanted, found, 1);
    }
  }

  if (found.size < wanted.size) {
    const placed = new Date(placedAt);
    const from = new Date(placed.getTime() - 14 * 86_400_000).toISOString();
    const to = new Date(placed.getTime() + 3_600_000).toISOString();
    await collect(`created_at:>='${from}' created_at:<='${to}'`, wanted, found, 20);
  }

  return found;
}

/**
 * Moves every upload on the order into its folder. Files already there are
 * left as they are; `missing` counts addresses with no file found.
 */
export async function fileOrderUploads(
  order: StudioOrder,
): Promise<{ moved: number; missing: number }> {
  const urls = [
    ...new Set(order.items.flatMap((item) => item.photos.map((photo) => photo.url))),
  ];
  if (urls.length === 0) return { moved: 0, missing: 0 };

  const folder = await ensurePath([...ORDERS_PATH, orderFolderName(order.name)]);

  const found = await filesFor(urls, order.createdAt);
  const moves: string[] = [];
  let missing = 0;
  for (const url of urls) {
    const file = found.get(withoutQuery(url));
    if (!file) {
      missing += 1;
      console.warn(`[orders] ${order.name}: no file in Shopify for ${fileNameOf(url)}`);
      continue;
    }
    if (file.path.startsWith(`${folder}/`)) continue;
    moves.push(file.id);
  }

  // Sent a few at a time: one bad file fails the whole call.
  for (let start = 0; start < moves.length; start += 10) {
    const data = await files<{ fileUpdate: { userErrors: UserError[] } }>(FILE_UPDATE, {
      files: moves
        .slice(start, start + 10)
        .map((id) => ({ id, parentDirectoryPath: folder })),
    });
    if (data.fileUpdate.userErrors.length) {
      throw new ShopifyError(
        data.fileUpdate.userErrors.map((error) => error.message).join("; "),
      );
    }
  }

  return { moved: moves.length, missing };
}
