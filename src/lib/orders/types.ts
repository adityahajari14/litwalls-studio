import type { PhotoFormatId } from "@/lib/orders/photo-formats";
import type { PieceId } from "@/lib/orders/pieces";
import type { SizeId } from "@/lib/print/types";

/**
 * Customer orders, and the print files each one needs.
 *
 * The storefront stores each uploaded photo in Shopify Files and puts its link
 * on the order line as a line property: "Artwork", "Artwork 2" … (plus a
 * "Crop n" note when the crop could not be baked into the uploaded file).
 * Studio reads those lines, prepares print files at the size the customer
 * bought, and files them to Drive.
 *
 * A catalogue poster's print files already exist in its own Drive folder
 * (the product's custom.drive_folder link), so for those Studio puts a
 * shortcut to the right size in the order's folder and fetches a copy.
 *
 * Every print then waits in the print pool until the sheets of its order's job
 * are made (see `job-store.ts`).
 */

/**
 * What a custom line is, from its product.
 *
 * `poster` and `split` are one photo printed at one size (a split is that photo
 * across three panels). `photo-set` is the Retro / Mini Pocket prints and the
 * free-gift pack: several photos, each on its own bordered print. Those are
 * printed several to a sheet, not one file each.
 */
export type OrderItemKind = "poster" | "split" | "photo-set" | "catalogue";

/**
 * waiting     found, not started
 * processing  being prepared or uploaded right now
 * pooled      its prints are made, waiting to go on a sheet
 * done        every print is on a sheet
 * failed      something went wrong; `error` says what
 * later       a kind Studio cannot prepare yet (the free-gift pack)
 */
export type ItemStatus = "waiting" | "processing" | "pooled" | "done" | "failed" | "later";

/**
 * waiting     found, queued or not started
 * processing  at least one item is being prepared
 * done        every item is on a sheet and the order is marked in Shopify
 * partial     everything Studio can do is done, but some prints still wait for a
 *             sheet, or some items are for later
 * failed      at least one item failed
 */
export type OrderStatus = "waiting" | "processing" | "done" | "partial" | "failed";

export type OrderPhoto = {
  /** Position in the line: "Artwork" is 0, "Artwork 2" is 1. */
  index: number;
  url: string;
  /** The "Crop n" note, only present when the crop was not baked in. */
  crop?: string;
};

/**
 * One print, made and waiting for (or already on) a sheet: a bordered photo
 * print, a poster, or one panel of a split. The file lives in the print pool, not in the order's work folder,
 * because it has to outlive the order's processing until its sheet is made.
 */
export type PoolPrint = {
  /** Which photo of the line: 0 for "Artwork". For a split, which panel, from 0. */
  index: number;
  /** What it is on a sheet. Photo prints from before jobs have none: their item's `format`. */
  piece?: PieceId;
  /** The print's PNG, relative to the pool folder. */
  file: string;
  /** How many of this print the customer bought (the line's quantity). */
  copies: number;
  /** How many of those copies are on an uploaded sheet already. */
  sheeted: number;
};

export type OrderItem = {
  /** Shopify's id for the order line. */
  lineId: string;
  title: string;
  handle: string;
  kind: OrderItemKind;
  /** Null when the size could not be read, which fails the item with a reason. */
  sizeId: SizeId | null;
  /** For a photo set: which bordered print it is. Null when it could not be told. */
  format?: PhotoFormatId | null;
  /** For a photo set: how many photos the set should hold ("Set of 10" → 10). */
  expectedPhotos?: number | null;
  /** As Shopify names it, for display: "A4". */
  sizeLabel: string;
  quantity: number;
  /** A single poster the customer asked for without its white border. */
  borderless?: boolean;
  /** The free-gift pack rather than something the customer paid for. */
  gift: boolean;
  /** What the customer wrote in the order note box, if anything. */
  note?: string;
  photos: OrderPhoto[];
  status: ItemStatus;
  error?: string;
  /** Why it failed, when its job was told to print without it. Undone if the order leaves the job. */
  leftOut?: string;
  /** Things worth a look that did not stop the item, e.g. a very small photo. */
  warnings: string[];
  /** Drive folder holding this item's files. */
  folderId?: string;
  /** Names of the files that are on Drive for this item. */
  files: string[];
  /** Its prints, once they are made. */
  prints?: PoolPrint[];
  /** From before jobs: the numbers of the sheets its prints went on. */
  sheets?: number[];
  /** For a catalogue poster: the Drive folder holding its print files. */
  printFolderId?: string;
  /** For a catalogue poster: whether the product is a split poster, when known. */
  split?: boolean;
};

export type StudioOrder = {
  /** Shopify's numeric order id, as a string. */
  id: string;
  /** "#1012". */
  name: string;
  /** When the customer placed it, ISO. */
  createdAt: string;
  items: OrderItem[];
  status: OrderStatus;
  /** What is happening now, for the screen: "Upscaling photo 1 of 3". */
  activity?: string;
  /** A problem with the order as a whole rather than one item. */
  error?: string;
  /** The order's Drive folder. */
  driveFolderId?: string;
  driveUrl?: string;
  /** True once the Shopify order carries the done tag and the Drive link. */
  markedInShopify: boolean;
  /** When Studio first saw it. */
  seenAt: number;
  updatedAt: number;
  /** Set while processing; a stale one means the server stopped mid-order. */
  startedAt?: number;
  /** True once the customer's uploads sit in the order's folder in Shopify Files. */
  uploadsFiled?: boolean;
};

/** The product handles Studio knows how to prepare. */
export const ORDER_PRODUCTS: Record<string, OrderItemKind> = {
  "custom-poster": "poster",
  "custom-split-poster": "split",
  "retro-prints": "photo-set",
  "mini-pocket-prints-pack-of-5": "photo-set",
};

/** Added to the Shopify order once its print files are on Drive. */
export const DONE_TAG = "print-files-ready";
