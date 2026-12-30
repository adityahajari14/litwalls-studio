import "server-only";

import { driveFolderUrl } from "@/lib/drive/naming";
import { numericId, type ShopifyLine, type ShopifyOrder } from "@/lib/orders/extract";
import { DONE_TAG } from "@/lib/orders/types";
import { admin } from "@/lib/shopify/admin";
import { ShopifyError } from "@/lib/shopify/storefront";

/**
 * Studio's side of the conversation with Shopify about orders.
 *
 * Reads orders and their lines — never a customer's name, address or contact
 * details — and, once an order's print files are on Drive, tags the order and
 * writes the Drive link to a metafield. Needs `read_orders`, `read_all_orders`
 * and `write_orders` on the Admin token.
 */

const LINE_FIELDS = /* GraphQL */ `
  id
  title
  variantTitle
  quantity
  product {
    handle
    tags
    driveFolder: metafield(namespace: "custom", key: "drive_folder") {
      value
    }
  }
  variant {
    selectedOptions {
      name
      value
    }
  }
  customAttributes {
    key
    value
  }
`;

/**
 * Kept modest on purpose: Shopify prices a query by the most it could return,
 * and 20 orders of 15 lines is well under its 1000-point ceiling where 50 of
 * 50 is not. An order with more lines than fit is read again by itself.
 */
const RECENT_ORDERS = /* GraphQL */ `
  query RecentOrders($after: String, $query: String!) {
    orders(first: 20, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        createdAt
        cancelledAt
        displayFulfillmentStatus
        tags
        lineItems(first: 15) {
          pageInfo {
            hasNextPage
          }
          nodes {
            ${LINE_FIELDS}
          }
        }
      }
    }
  }
`;

const ORDER_LINES = /* GraphQL */ `
  query OrderLines($id: ID!) {
    order(id: $id) {
      lineItems(first: 100) {
        nodes {
          ${LINE_FIELDS}
        }
      }
    }
  }
`;

type OrderNode = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  displayFulfillmentStatus: string;
  tags: string[];
  lineItems: { pageInfo: { hasNextPage: boolean }; nodes: ShopifyLine[] };
};

/** Never scan more than this many orders in one check. */
const MAX_ORDERS = 400;

/**
 * Recent orders that are not cancelled and not already marked done in Shopify
 * (with `includeDone`, those too).
 *
 * `days` bounds how far back a check looks; an order older than that which was
 * never prepared has to be queued by hand.
 */
export async function fetchRecentOrders(
  days = 45,
  { includeDone = false }: { includeDone?: boolean } = {},
): Promise<ShopifyOrder[]> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const query = `created_at:>=${since}${includeDone ? "" : ` -tag:${DONE_TAG}`}`;

  const found: ShopifyOrder[] = [];
  let after: string | null = null;

  while (found.length < MAX_ORDERS) {
    const data: {
      orders: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: OrderNode[];
      };
    } = await admin(RECENT_ORDERS, { after, query });

    for (const node of data.orders.nodes) {
      if (node.cancelledAt) continue;

      let lines = node.lineItems.nodes;
      if (node.lineItems.pageInfo.hasNextPage) {
        const full = await admin<{ order: { lineItems: { nodes: ShopifyLine[] } } | null }>(
          ORDER_LINES,
          { id: node.id },
        );
        lines = full.order?.lineItems.nodes ?? lines;
      }

      found.push({
        id: node.id,
        name: node.name,
        createdAt: node.createdAt,
        cancelledAt: node.cancelledAt,
        fulfilled: node.displayFulfillmentStatus === "FULFILLED",
        tags: node.tags,
        lines,
      });
    }

    if (!data.orders.pageInfo.hasNextPage) break;
    after = data.orders.pageInfo.endCursor;
  }

  return found;
}

const ORDER_TAGS = /* GraphQL */ `
  query OrderTags($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order {
        id
        tags
      }
    }
  }
`;

/**
 * Which of these orders (numeric ids) carry the done tag in Shopify now.
 *
 * Asked by id, so it works for an order of any age. One Shopify does not return
 * is not in the answer: nothing is known about it.
 */
export async function ordersMarkedReady(orderIds: string[]): Promise<Set<string>> {
  const ready = new Set<string>();
  for (let start = 0; start < orderIds.length; start += 100) {
    const ids = orderIds.slice(start, start + 100).map((id) => `gid://shopify/Order/${id}`);
    const data = await admin<{ nodes: ({ id?: string; tags?: string[] } | null)[] }>(ORDER_TAGS, { ids });
    for (const node of data.nodes) {
      // Shopify's tags ignore case.
      if (node?.id && node.tags?.some((tag) => tag.toLowerCase() === DONE_TAG)) {
        ready.add(numericId(node.id));
      }
    }
  }
  return ready;
}

const DEFINITION_CREATE = /* GraphQL */ `
  mutation DefineOrderPrintFiles($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition {
        id
      }
      userErrors {
        message
        code
      }
    }
  }
`;

const DEFINITION_PIN = /* GraphQL */ `
  mutation PinOrderPrintFiles($definitionId: ID!) {
    metafieldDefinitionPin(definitionId: $definitionId) {
      userErrors {
        message
      }
    }
  }
`;

const TAGS_ADD = /* GraphQL */ `
  mutation TagOrder($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors {
        message
      }
    }
  }
`;

const METAFIELDS_SET = /* GraphQL */ `
  mutation SetOrderPrintFiles($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors {
        message
      }
    }
  }
`;

export const PRINT_FILES_NAMESPACE = "custom";
export const PRINT_FILES_KEY = "print_files";

const holder = globalThis as typeof globalThis & { __litwallsOrderMetafield?: boolean };

/**
 * Create and pin the order metafield once per server run, so the link shows on
 * the order page in Shopify admin. Best effort: the value can be written
 * without a definition, it just is not pinned, so a failure is logged only.
 */
async function ensureDefinition(): Promise<void> {
  if (holder.__litwallsOrderMetafield) return;
  try {
    const data = await admin<{
      metafieldDefinitionCreate: {
        createdDefinition: { id: string } | null;
        userErrors: { message: string; code?: string }[];
      };
    }>(DEFINITION_CREATE, {
      definition: {
        name: "Print files",
        namespace: PRINT_FILES_NAMESPACE,
        key: PRINT_FILES_KEY,
        type: "url",
        ownerType: "ORDER",
        description:
          "Google Drive folder with this order's print files. Filled in by Litwalls Studio.",
      },
    });

    const { createdDefinition, userErrors } = data.metafieldDefinitionCreate;
    const taken = userErrors.some((error) => error.code === "TAKEN");
    if (userErrors.length && !taken) {
      console.warn(
        `[orders] could not define the order metafield: ${userErrors.map((e) => e.message).join("; ")}`,
      );
      return;
    }
    if (createdDefinition) {
      await admin(DEFINITION_PIN, { definitionId: createdDefinition.id }).catch(() => undefined);
    }
    holder.__litwallsOrderMetafield = true;
  } catch (cause) {
    console.warn(
      `[orders] could not define the order metafield: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * Record on the Shopify order that its print files are ready: the Drive link
 * first, the tag last. The tag is what later checks look for, so it only goes
 * on once the link is there.
 */
export async function markOrderReady(orderId: string, driveFolderId: string): Promise<void> {
  // A trial run against made-up orders must not write to the real store.
  if (process.env.STUDIO_ORDERS_DRY_RUN === "1") {
    console.log(`[orders] dry run: not marking order ${orderId} in Shopify`);
    return;
  }

  await ensureDefinition();
  const gid = `gid://shopify/Order/${orderId}`;

  const link = await admin<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    METAFIELDS_SET,
    {
      metafields: [
        {
          ownerId: gid,
          namespace: PRINT_FILES_NAMESPACE,
          key: PRINT_FILES_KEY,
          type: "url",
          value: driveFolderUrl(driveFolderId),
        },
      ],
    },
  );
  if (link.metafieldsSet.userErrors.length) {
    throw new ShopifyError(
      link.metafieldsSet.userErrors.map((error) => error.message).join("; "),
    );
  }

  const tagged = await admin<{ tagsAdd: { userErrors: { message: string }[] } }>(TAGS_ADD, {
    id: gid,
    tags: [DONE_TAG],
  });
  if (tagged.tagsAdd.userErrors.length) {
    throw new ShopifyError(tagged.tagsAdd.userErrors.map((error) => error.message).join("; "));
  }
}
