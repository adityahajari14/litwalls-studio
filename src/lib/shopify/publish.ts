import "server-only";

import { readFile } from "node:fs/promises";

import { stageLibraryImage } from "@/lib/library/media";
import { jobAsset } from "@/lib/pipeline/paths";
import { descriptionFor } from "@/lib/print/description";
import { effectiveGallery } from "@/lib/print/gallery";
import {
  FALLBACK_SPLIT_PRICES,
  resolvePriceTable,
  validCompareAt,
} from "@/lib/print/pricing";
import { SIZES, sizeIdsFor, sizesFor } from "@/lib/print/sizes";
import { seoDescriptionFor, seoTitleFor, skuFor } from "@/lib/print/identity";
import {
  forgetPublished,
  listPublished,
  recordPublished,
} from "@/lib/pipeline/registry";
import { categoriesFor } from "@/lib/print/categories";
import { productOrientation } from "@/lib/print/orientation";
import { requiredTagsFor, withRequiredTags } from "@/lib/print/tags";
import {
  formatTitle,
  parseTitle,
  stripOfficial,
  subjectKey,
} from "@/lib/print/title";
import type {
  Batch,
  Category,
  PosterJob,
  ShopifyRefs,
  SizeId,
} from "@/lib/print/types";
import { err, ok, type Result } from "@/lib/result";
import {
  admin,
  createImageUpload,
  uploadToStagedTarget,
} from "@/lib/shopify/admin";
import { Numberer } from "@/lib/shopify/numbering";

/**
 * Create the Shopify product: one product, four size variants.
 *
 * `productSet` rather than `productCreate`, which only supports a product's
 * INITIAL variant and would need a three-call dance to add the rest — three
 * chances to fail halfway and leave a broken product. productSet takes
 * options, variants and files in one declarative call, so a retry converges
 * on the same product instead of creating a duplicate.
 */

const PRODUCT_SET = /* GraphQL */ `
  mutation AdminProductSet($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product {
        id
        handle
        title
        status
        media(first: 25) {
          nodes {
            id
            alt
          }
        }
        variants(first: 10) {
          nodes {
            id
            title
            price
            selectedOptions {
              name
              value
            }
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const PRODUCT_EXISTS = /* GraphQL */ `
  query ProductExists($id: ID!) {
    product(id: $id) {
      id
    }
  }
`;

const PUBLICATIONS = /* GraphQL */ `
  query Publications {
    publications(first: 25) {
      nodes {
        id
        name
      }
    }
  }
`;

/**
 * Joining a MANUAL collection.
 *
 * Tags cannot do this: a manual collection has no rule to satisfy, so
 * membership is an explicit add. Kept out of the `productSet` input on
 * purpose — that mutation is declarative, and handing it a collection list
 * would make it authoritative over membership the store manages by rule.
 */
const COLLECTION_ADD = /* GraphQL */ `
  mutation AddToCollection($id: ID!, $productIds: [ID!]!) {
    collectionAddProducts(id: $id, productIds: $productIds) {
      userErrors {
        field
        message
      }
    }
  }
`;

const PUBLISHABLE_PUBLISH = /* GraphQL */ `
  mutation Publish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors {
        field
        message
      }
    }
  }
`;

/**
 * The product's image gallery, in display order.
 *
 * Built from `job.images` when a human has curated it on the review screen,
 * and otherwise defaulted to "every rendered mockup, then every library
 * image". The default matters: a batch published without anyone opening the
 * review screen should still get a proper gallery rather than nothing.
 *
 * A single failed image never fails the publish — a product with one missing
 * gallery shot is worth far more than no product at all.
 */
async function stageGallery(
  job: PosterJob,
  subject: string,
): Promise<{ originalSource: string; alt: string }[]> {
  const curated = effectiveGallery(job);
  const out: { originalSource: string; alt: string }[] = [];

  for (const ref of curated) {
    try {
      if (ref.kind === "mockup") {
        const mockup = job.mockups.find((m) => m.templateId === ref.templateId);
        if (!mockup) continue;
        out.push(
          await stageImage(job, mockup.relPath, `${subject} — in a room`),
        );
      } else if (ref.kind === "library") {
        const file = await stageLibraryImage(ref.libraryId);
        if (file) out.push(file);
      } else {
        out.push(await stageImage(job, ref.relPath, subject));
      }
    } catch (cause) {
      console.warn(
        `publish: skipped a gallery image for ${job.sourceName}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
  }

  return out;
}

async function stageImage(
  job: PosterJob,
  relPath: string,
  altText: string,
): Promise<{ originalSource: string; alt: string }> {
  const bytes = await readFile(jobAsset(job.batchId, job.id, relPath));
  const filename = `${job.id}-${relPath.replace(/\//g, "-")}`;

  const target = await createImageUpload({
    filename,
    mimeType: "image/jpeg",
    fileSize: bytes.byteLength,
  });
  await uploadToStagedTarget(target, bytes, filename, "image/jpeg");

  return { originalSource: target.resourceUrl, alt: altText };
}

/**
 * Every sales channel to publish to.
 *
 * ALL of them, not a guess at the right one. This store has four publications
 * — Online Store, Point of Sale, "Litwalls Headless" and "Headless" — and
 * every existing product is on all four. An earlier version picked the first
 * name matching /headless/, chose the wrong one of the two, and produced a
 * product that looked published in the admin while being completely invisible
 * to the storefront's getProduct(). That is the single most confusing failure
 * this pipeline can produce, because nothing about it looks broken.
 *
 * SHOPIFY_PUBLICATION_ID still overrides, for a store that genuinely wants
 * one channel only.
 */
async function publicationIds(): Promise<string[]> {
  const configured = process.env.SHOPIFY_PUBLICATION_ID?.trim();
  if (configured) return [configured];

  try {
    const data = await admin<{
      publications: { nodes: { id: string; name: string }[] };
    }>(PUBLICATIONS);
    return data.publications.nodes.map((node) => node.id);
  } catch {
    return [];
  }
}

/**
 * Add the product to every collection a tag cannot reach.
 *
 * Best-effort, like channel publication: the product exists either way, and
 * failing a whole publish over a membership fixable with one click in the
 * admin would be the wrong trade. Warns per collection so the reason is in
 * the log rather than inferred from an empty collection page later.
 */
async function joinManualCollections(
  productId: string,
  categories: readonly Category[],
): Promise<void> {
  for (const category of categories) {
    if (category.smart) continue;
    try {
      await admin(COLLECTION_ADD, {
        id: category.collectionId,
        productIds: [productId],
      });
    } catch (cause) {
      console.warn(
        `publish: could not add the product to "${category.label}": ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
  }
}

/** The number an already-published poster's title carries, if it can be found. */
/**
 * Whether Shopify still has this product. A product deleted in the admin
 * leaves its id behind in the job, and `productSet` with a dead id fails with
 * "input.id: Product does not exist" instead of creating anything.
 */
/**
 * A product with exactly this title created since `since`, that no poster has
 * recorded — i.e. the one a create whose answer never arrived made. Asked a
 * few times because Shopify's product search lags a create by a few seconds.
 */
async function findJustCreated(
  title: string,
  since: number,
): Promise<string | null> {
  const known = new Set(
    (await listPublished()).map((entry) => entry.productId),
  );
  const after = new Date(since - 60_000).toISOString();
  for (const wait of [3000, 6000, 10000]) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      const data = await admin<{
        products: { nodes: { id: string; title: string; createdAt: string }[] };
      }>(JUST_CREATED, {
        query: `title:${JSON.stringify(title)} created_at:>'${after}'`,
      });
      const match = data.products.nodes.filter(
        (node) => node.title === title && !known.has(node.id),
      );
      if (match.length === 1) return match[0].id;
      if (match.length > 1) return null; // ambiguous: leave it to a human
    } catch {
      // Still unreachable; try again, then give up.
    }
  }
  return null;
}

const JUST_CREATED = /* GraphQL */ `
  query JustCreated($query: String!) {
    products(first: 5, query: $query, sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        title
        createdAt
      }
    }
  }
`;

async function productExists(id: string): Promise<boolean> {
  const data = await admin<{ product: { id: string } | null }>(PRODUCT_EXISTS, {
    id,
  });
  return data.product !== null;
}

async function existingSequence(job: PosterJob): Promise<number | null> {
  if (job.shopify?.sequence) return job.shopify.sequence;
  const record = (await listPublished()).find(
    (entry) => entry.productId === job.shopify?.productId,
  );
  return record ? (parseTitle(record.title)?.sequence ?? null) : null;
}

/** The subject a published product was last titled with, from the registry. */
async function publishedSubject(
  productId: string,
  adopted: { title: string } | null,
): Promise<string | null> {
  const record = (await listPublished()).find((entry) => entry.productId === productId);
  if (record?.subject) return record.subject;
  const title = record?.title ?? adopted?.title;
  return title ? (parseTitle(title)?.subject ?? null) : null;
}

export async function publishJob(options: {
  job: PosterJob;
  batch: Batch;
  settingsPrices: Partial<Record<SizeId, string>>;
  settingsCompareAt: Partial<Record<SizeId, string>>;
  /** Dashboard defaults for split-3 posters — a different product from a
   *  single sheet at the same nominal size, priced separately. */
  settingsSplitPrices: Partial<Record<SizeId, string>>;
  settingsSplitCompareAt: Partial<Record<SizeId, string>>;
  descriptionTemplate: string;
  numberer: Numberer;
  /** DRAFT keeps it out of the storefront until variants are supported. */
  status?: "ACTIVE" | "DRAFT";
}): Promise<Result<ShopifyRefs>> {
  const { job, batch, numberer } = options;
  const isSplit = job.kind === "split3";
  // Split-3 does not sell at A5 — three 148mm-wide panels is not a product —
  // so every size-driven step below iterates this rather than the full list.
  const sizes = sizesFor(job.kind);

  // Stripped again here, not only when Gemini answers: a poster analysed
  // before the rule existed, or a subject typed by hand, must not publish
  // with "official" in its title either.
  const subject = stripOfficial(job.metadata?.subject?.trim() ?? "");
  if (!subject) return err("Set a subject before publishing.");
  if (job.assets.length === 0) return err("This poster has not been rendered.");

  // Main first. On an auto batch this is what the model chose and a human
  // approved; otherwise it is the batch's one collection. Empty is only
  // possible on an auto batch nothing was filed into, and it stops the
  // publish rather than defaulting: a product with no collection is live,
  // findable by nobody, and titled after a collection it is not in.
  const categories = categoriesFor(job, batch);
  const category = categories[0];
  if (!category) {
    return err(
      "This poster has not been filed into a collection. " +
        "Pick one on the review screen before publishing.",
    );
  }

  // Claimed here, moments before the mutation, against a catalogue snapshot
  // taken for this run — not at analyze time, when a number could since have
  // been taken by another publish.
  //
  // A republish keeps the number it already has: the catalogue now contains
  // this very product, so claiming again would hand out the NEXT number and
  // rename a live product. Products published before the number was recorded
  // are recovered from the title the registry kept.
  //
  // If the product has been deleted in Shopify since, there is nothing to
  // update: it is created again as a new product, taking its old number back
  // when nothing else has used it meanwhile.
  let productId = job.shopify?.productId ?? null;
  let deletedProductId: string | null = null;

  // A product this very poster already created, that the job never heard
  // about: the server stopped, or the connection dropped, between Shopify
  // creating it and the job being saved. The registry is written straight
  // after the create, so it knows. Update that product rather than creating a
  // second copy of it on the storefront.
  let adopted: { productId: string; title: string } | null = null;
  if (!productId) {
    const mine = (await listPublished())
      .filter(
        (entry) => entry.batchId === job.batchId && entry.jobId === job.id,
      )
      .sort((a, b) => b.publishedAt - a.publishedAt)[0];
    if (mine) {
      adopted = { productId: mine.productId, title: mine.title };
      productId = mine.productId;
    }
  }

  if (productId) {
    try {
      if (!(await productExists(productId))) {
        deletedProductId = productId;
        productId = null;
      }
    } catch (cause) {
      return err(
        `Could not check whether the Shopify product still exists: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
  }

  const previousSequence = job.shopify
    ? await existingSequence(job)
    : adopted
      ? (parseTitle(adopted.title)?.sequence ?? null)
      : null;
  // The subject the existing product's number was claimed under. When the
  // title has since been changed (regenerated, or edited by hand), keeping
  // that number would put "New Subject #06" beside a different poster that
  // already holds it — so a changed subject claims ITS next free number.
  const previousSubject = productId ? await publishedSubject(productId, adopted) : null;
  const subjectChanged =
    previousSubject !== null && subjectKey(previousSubject) !== subjectKey(subject);
  const sequence = productId
    ? subjectChanged
      ? numberer.claim(subject)
      : (previousSequence ?? job.metadata?.sequence ?? numberer.claim(subject))
    : previousSequence !== null && numberer.reserve(subject, previousSequence)
      ? previousSequence
      : (job.metadata?.sequence ?? numberer.claim(subject));
  const title = formatTitle(
    {
      subject,
      sequence,
      subtitle: job.metadata?.subtitle
        ? stripOfficial(job.metadata.subtitle) || null
        : null,
    },
    category,
  );

  const prices = resolvePriceTable(
    {
      job: job.priceOverrides,
      batch: batch.prices,
      settings: isSplit ? options.settingsSplitPrices : options.settingsPrices,
    },
    sizeIdsFor(job.kind),
    isSplit ? FALLBACK_SPLIT_PRICES : undefined,
  );
  const compareAt = resolvePriceTable(
    {
      job: job.compareAtOverrides,
      batch: batch.compareAt,
      settings: isSplit
        ? options.settingsSplitCompareAt
        : options.settingsCompareAt,
    },
    sizeIdsFor(job.kind),
    isSplit ? FALLBACK_SPLIT_PRICES : undefined,
  );

  try {
    // The gallery: mockups first, then shared library images. Mockups lead
    // because a poster on a wall sells better than a flat scan of it, and
    // Shopify uses the first image as the thumbnail everywhere — collection
    // cards, search, checkout.
    //
    // The print files for each size are NOT sent. They are the artwork the
    // customer pays to have printed, not product photography: they go to
    // Google Drive (see stages/drive.ts), and putting them on the storefront
    // hands out the very files that are being sold.
    const gallery = await stageGallery(job, subject);
    if (gallery.length === 0) {
      console.warn(
        `publish: "${subject}" has no gallery images, so the product will have none — render mockups or attach a library image.`,
      );
    }

    const variants = sizes.map((size) => {
      const price = prices[size.id];
      return {
        optionValues: [{ optionName: "Size", name: size.label }],
        price,
        compareAtPrice: validCompareAt(compareAt[size.id], price),
        // No product in the catalogue had a SKU. For print-to-order this is
        // the field that tells whoever is printing exactly what to print
        // straight off the order line, without opening the product.
        inventoryItem: {
          sku: skuFor({
            category,
            subject,
            sequence,
            sizeId: size.id,
            split: job.kind === "split3",
          }),
        },
        // Print-on-demand never goes out of stock, so selling must not be
        // blocked by an inventory count nobody is maintaining.
        inventoryPolicy: "CONTINUE",
      };
    });

    // Deduplicated by source: a file listed twice makes Shopify reject the
    // whole mutation, and the same library image can be attached twice.
    const seen = new Set<string>();
    const files = gallery
      .filter((file) => {
        if (seen.has(file.originalSource)) return false;
        seen.add(file.originalSource);
        return true;
      })
      .map((file) => ({ ...file, contentType: "IMAGE" as const }));

    type ProductSetData = {
      productSet: {
        product: {
          id: string;
          handle: string;
          media: { nodes: { id: string; alt: string | null }[] };
          variants: {
            nodes: {
              id: string;
              selectedOptions: { name: string; value: string }[];
            }[];
          };
        } | null;
        userErrors: {
          field: string[] | null;
          message: string;
          code?: string;
        }[];
      };
    };
    const send = (id: string | null) =>
      admin<ProductSetData>(
        PRODUCT_SET,
        {
          synchronous: true,
          input: {
            // An existing id makes this an update rather than a create, which is
            // what keeps a retry from producing a second product.
            ...(id ? { id } : {}),
            title,
            descriptionHtml: descriptionFor(
              subject,
              stripOfficial(job.metadata?.description ?? ""),
              options.descriptionTemplate,
            ),
            vendor: "Litwalls",
            status: options.status ?? "ACTIVE",
            // Every structural tag is guaranteed here rather than trusted to the
            // model or the human: this store's collections are smart collections
            // keyed on tags, so a missing tag means a product that is live and
            // appears nowhere. That now covers EVERY collection the poster is
            // filed into, not just the main one, plus the orientation and format
            // tags a shopper filters on.
            tags: withRequiredTags(
              job.metadata?.tags ?? [],
              requiredTagsFor({
                categories,
                orientation: productOrientation(job),
                kind: job.kind,
              }),
            ),
            // Every hand-made product in the catalogue carries an SEO description
            // and Studio was publishing none — making its products strictly worse
            // in search than the ones done by hand. The title is written rather
            // than defaulted: Shopify would otherwise use "Spider Man #06 | Marvel
            // Posters", where the "#06" is meaningless to a shopper.
            seo: {
              title: seoTitleFor({ subject, category }),
              description: seoDescriptionFor(subject, job.kind),
            },
            productOptions: [
              {
                name: "Size",
                values: sizes.map((size) => ({ name: size.label })),
              },
            ],
            files,
            variants,
          },
        },
        // Creating is not safe to repeat: if Shopify made the product and only
        // the answer was lost, a retry makes a second one. An update (an id is
        // passed) converges on the same product however often it is sent.
        { idempotent: Boolean(id) },
      );

    let data: ProductSetData;
    const sentAt = Date.now();
    try {
      data = await send(productId);
    } catch (cause) {
      if (productId) throw cause;
      // The create may have gone through with only the answer lost. Look for
      // it before reporting a failure, so the next publish does not make a
      // second one beside it.
      const made = await findJustCreated(title, sentAt);
      if (!made) throw cause;
      data = await send(made);
    }

    const { product, userErrors } = data.productSet;
    if (userErrors.length) {
      return err(
        userErrors
          .map((e) => `${e.field?.join(".") ?? "product"}: ${e.message}`)
          .join("; "),
      );
    }
    if (!product) return err("Shopify returned no product");

    const variantIds: Partial<Record<SizeId, string>> = {};
    for (const node of product.variants.nodes) {
      const value = node.selectedOptions.find((o) => o.name === "Size")?.value;
      const match = SIZES.find((size) => size.label === value);
      if (match) variantIds[match.id] = node.id;
    }

    const mediaIds: Record<string, string> = {};
    for (const node of product.media.nodes) {
      if (node.alt) mediaIds[node.alt] = node.id;
    }

    // Smart collections are joined by the tags above; a manual one needs an
    // explicit add, which is why this exists at all.
    await joinManualCollections(product.id, categories);

    // Channel publication is best-effort: the product exists either way, and
    // failing the whole publish over something fixable with one click in the
    // admin would be the wrong trade. A DRAFT product stays invisible
    // regardless, so this is safe to run for both statuses.
    const channels = await publicationIds();
    if (channels.length > 0) {
      try {
        await admin(PUBLISHABLE_PUBLISH, {
          id: product.id,
          input: channels.map((publicationId) => ({ publicationId })),
        });
      } catch (cause) {
        console.warn(
          `publish: product created but not published to its sales channels: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      }
    } else {
      console.warn(
        "publish: no sales channels found — the product will not appear on the storefront.",
      );
    }

    // The deleted product's registry entry would otherwise sit beside the new
    // one, listing a product that no longer exists and still matching
    // duplicate checks against it.
    if (deletedProductId && deletedProductId !== product.id) {
      await forgetPublished(deletedProductId).catch(() => undefined);
    }

    // Recorded OUTSIDE the batch, so duplicate detection still recognises this
    // artwork after the batch is deleted — which is exactly when the record
    // starts being worth having. Best-effort: the product is live either way,
    // and losing a registry entry must not report the publish as failed.
    await recordPublished({
      fingerprint: job.probe?.fingerprint ?? "",
      productId: product.id,
      handle: product.handle,
      title,
      subject,
      categoryId: category.id,
      categoryLabel: category.label,
      status: options.status ?? "ACTIVE",
      publishedAt: Date.now(),
      batchId: job.batchId,
      jobId: job.id,
      sourceName: job.sourceName,
    }).catch((cause) => {
      console.warn(
        `publish: could not record "${title}" in the registry: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    });

    return ok({
      productId: product.id,
      handle: product.handle,
      variantIds,
      mediaIds,
      sequence,
      publishedAt: Date.now(),
    });
  } catch (cause) {
    return err(
      `Publish failed for "${title}": ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
}
