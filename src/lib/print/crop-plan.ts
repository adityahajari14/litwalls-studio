import { cropRectFor, rectFromFrame } from "@/lib/image/crop-rect";
import { printOrientation } from "@/lib/print/orientation";
import { cropAspectFor } from "@/lib/print/sizes";
import type { NormRect, PosterJob, SizeId } from "@/lib/print/types";

/**
 * Which crop a size is cut with — the ONE answer, shared by the renderer and
 * the review screen's editor, so what is drawn on screen is what is printed.
 *
 * PURE: no sharp, no filesystem. The editor imports it in the browser.
 *
 * In order, the first that exists wins:
 *
 *   1. unlinked — a human unlinked this size and placed it by hand;
 *   2. manual   — a human moved the shared crop (every linked size follows);
 *   3. ai       — the model's crop, averaged across sizes and reviewed;
 *   4. legacy   — a per-size crop from before the shared frame existed;
 *   5. auto     — the geometric crop around the subject box.
 */

export type CropSource = "unlinked" | "manual" | "ai" | "legacy" | "auto";

export type CropJob = Pick<
  PosterJob,
  "kind" | "probe" | "focal" | "cropOverrides" | "cropFrame" | "aiCrop" | "aiCrops"
>;

export function cropTargetAspect(
  job: Pick<PosterJob, "kind" | "probe">,
  sizeId: SizeId,
): number {
  // The orientation the FILES are cut in — portrait for a split poster
  // whichever way round its source is, since a panel is a portrait sheet.
  return cropAspectFor(sizeId, job.kind, printOrientation(job));
}

export function resolveCrop(
  job: CropJob,
  sizeId: SizeId,
  source: { width: number; height: number },
): { rect: NormRect; source: CropSource } {
  const override = job.cropOverrides[sizeId];
  if (override) return { rect: override, source: "unlinked" };

  const aspect = cropTargetAspect(job, sizeId);

  if (job.cropFrame) {
    return { rect: rectFromFrame(job.cropFrame, source, aspect), source: "manual" };
  }
  if (job.aiCrop) {
    return { rect: rectFromFrame(job.aiCrop.frame, source, aspect), source: "ai" };
  }
  const legacy = job.aiCrops?.[sizeId];
  if (legacy) return { rect: legacy.rect, source: "legacy" };

  return {
    rect: cropRectFor({
      source,
      targetAspect: aspect,
      subject: job.focal?.subject,
      anchor: job.focal?.anchor,
    }),
    source: "auto",
  };
}
