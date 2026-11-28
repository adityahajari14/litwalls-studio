import "server-only";

import { findFocalPoint } from "@/lib/gemini/focal";
import { aiCropFor } from "@/lib/gemini/crop-ai";
import { describePoster } from "@/lib/gemini/metadata";
import { jobAsset } from "@/lib/pipeline/paths";
import { MASTER_FILE } from "@/lib/pipeline/stages/upscale";
import { readBatch } from "@/lib/pipeline/store";
import { fetchCatalogue } from "@/lib/shopify/numbering";
import { fetchCategories } from "@/lib/shopify/collections";
import { categoriesFor, isAutoBatch, resolveCategories } from "@/lib/print/categories";
import { cropTargetAspect } from "@/lib/print/crop-plan";
import { parseTitle } from "@/lib/print/title";
import { sizesFor } from "@/lib/print/sizes";
import type {
  AiMetadata,
  Category,
  FocalPoint,
  PosterJob,
} from "@/lib/print/types";

/**
 * Ask Gemini what this poster is, and where its subject sits.
 *
 * This is the one stage that costs money, so it checks its own output first
 * and skips work that has already been done. Re-running a batch after a crash
 * must not re-bill every poster.
 */

export type AnalyzeResult = { metadata: AiMetadata; focal: FocalPoint };

/**
 * Existing subjects and tags, fetched once per batch run.
 *
 * Passed into the prompt so Gemini reuses the exact spelling already in the
 * catalogue rather than inventing a near-duplicate. Cached for a few minutes
 * because a twenty-poster batch would otherwise make twenty identical
 * catalogue fetches.
 */
type Vocabulary = { subjects: string[]; tags: string[] };

let cache: { at: number; value: Vocabulary } | null = null;
const CACHE_MS = 5 * 60 * 1000;

export async function loadVocabulary(): Promise<Vocabulary> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;

  try {
    const { titles, tags } = await fetchCatalogue();
    const subjects = new Set<string>();
    for (const title of titles) {
      const parts = parseTitle(title);
      if (parts) subjects.add(parts.subject);
    }
    const value: Vocabulary = { subjects: [...subjects].sort(), tags };
    cache = { at: Date.now(), value };
    return value;
  } catch (cause) {
    // A vocabulary is an improvement, not a requirement. Losing it costs
    // consistency, not correctness, so it must not stop the batch.
    console.warn(
      `analyze: could not load catalogue vocabulary: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return { subjects: [], tags: [] };
  }
}

export async function analyze(job: PosterJob): Promise<Partial<PosterJob>> {
  const batch = await readBatch(job.batchId);
  if (!batch) throw new Error(`Batch not found for job ${job.id}`);

  // Skip work already done, but treat a fallback as unfinished: a poster that
  // fell back because the key was missing should get a real answer once the
  // key is present, without needing the job deleted and re-uploaded.
  const needsMetadata = !job.metadata || job.metadata.source === "fallback";
  const needsFocal = !job.focal || job.focal.source === "fallback";
  // Posters analysed before the shared, reviewed crop existed keep their old
  // per-size crops until someone re-crops them: re-running a batch must not
  // quietly move crops a human already looked at.
  const needsCrops = job.aiCrop === undefined && job.aiCrops === undefined;
  // An auto batch has no collection of its own, so filing this poster is real
  // work this stage owes — and work that survives a re-run, since a job whose
  // metadata was already written by an earlier version has a suggestion
  // stored but nothing resolved from it.
  const needsCategories =
    isAutoBatch(batch) && categoriesFor(job, batch).length === 0;
  if (!needsMetadata && !needsFocal && !needsCrops && !needsCategories) {
    return {};
  }

  const image = jobAsset(job.batchId, job.id, MASTER_FILE);
  const vocabulary = needsMetadata
    ? await loadVocabulary()
    : { subjects: [], tags: [] };
  // Fetched once and used twice: to offer the model a list, and to resolve
  // what it picks back into real collections. Reading them twice would let a
  // collection renamed mid-batch produce a suggestion that resolves to
  // nothing.
  const available = needsMetadata || needsCategories ? await liveCategories() : [];

  // Both calls read the same image and neither depends on the other, so they
  // run together rather than doubling the wait.
  const [metadata, focal] = await Promise.all([
    needsMetadata
      ? describePoster({
          image,
          sourceName: job.sourceName,
          // Null on an auto batch: there is no collection to tell it about,
          // and inventing one would anchor the very answer we are asking for.
          category: batch.category,
          kind: job.kind,
          knownSubjects: vocabulary.subjects,
          knownTags: vocabulary.tags,
          collections: available.map((c) => ({ id: c.id, label: c.label })),
        })
      : Promise.resolve(job.metadata!),
    needsFocal
      ? findFocalPoint({ image, sourceName: job.sourceName })
      : Promise.resolve(job.focal!),
  ]);

  // After the focal point, which the crop model is given as a hint.
  const aiCrop = needsCrops ? await cropWithAi({ ...job, focal }) : job.aiCrop;

  const categories = needsCategories
    ? filedInto(metadata, available)
    : job.categories;

  return { metadata, focal, aiCrop, categories };
}

/**
 * Turn the model's ranked handles into collections, order intact.
 *
 * Empty is a legitimate answer and left as-is rather than backfilled with a
 * guess: the review screen shows an unfiled poster plainly and the publisher
 * refuses it, which is far better than quietly filing a poster somewhere
 * nobody chose.
 */
function filedInto(
  metadata: AiMetadata,
  available: readonly Category[],
): Category[] {
  const handles =
    metadata.suggestedCategoryIds ??
    (metadata.suggestedCategoryId ? [metadata.suggestedCategoryId] : []);
  return resolveCategories(handles, available);
}

/**
 * The model's crop for every size of this poster: proposed per shape,
 * averaged into one frame, reviewed by a second model. Null when there is no
 * probe yet or Gemini is unavailable — the renderer then cuts the geometric
 * crop, and the poster can be re-cropped later.
 */
export async function cropWithAi(job: PosterJob): Promise<PosterJob["aiCrop"]> {
  if (!job.probe) return null;
  return aiCropFor({
    master: jobAsset(job.batchId, job.id, MASTER_FILE),
    source: { width: job.probe.width, height: job.probe.height },
    kind: job.kind,
    sizes: sizesFor(job.kind),
    aspectOf: (sizeId) => cropTargetAspect(job, sizeId),
    focal: job.focal,
    sourceName: job.sourceName,
  });
}

/**
 * The collections available to file into.
 *
 * Best-effort: an unreachable Shopify costs a suggestion, not the batch, so a
 * failure here returns an empty list, the prompt simply omits the question,
 * and an auto batch's posters stay unfiled until someone re-runs or files
 * them by hand on the review screen.
 */
async function liveCategories(): Promise<Category[]> {
  try {
    return await fetchCategories();
  } catch (cause) {
    console.warn(
      `analyze: could not read collections from Shopify: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return [];
  }
}
