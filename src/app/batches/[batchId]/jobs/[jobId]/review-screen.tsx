"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { CropEditor } from "@/components/crop-editor";
import { GalleryEditor, type LibraryOption } from "@/components/gallery-editor";
import { PriceTable } from "@/components/price-table";
import { QualityViewer } from "@/components/quality-viewer";
import {
  Badge,
  BackLink,
  Button,
  Card,
  Field,
  Input,
  PageHeader,
  Section,
  Segmented,
  Textarea,
} from "@/components/ui";
import { frameFromRect, rectFromFrame } from "@/lib/image/crop-rect";
import { categoriesFor, isAutoBatch } from "@/lib/print/categories";
import { cropTargetAspect, resolveCrop } from "@/lib/print/crop-plan";
import { effectiveGallery } from "@/lib/print/gallery";
import {
  missingTags,
  ORIENTATION_TAGS,
  requiredTagsFor,
} from "@/lib/print/tags";
import { productOrientation } from "@/lib/print/orientation";
import { DPI_FLOOR, sizesFor, sizesTooBigFor } from "@/lib/print/sizes";
import { formatTitle } from "@/lib/print/title";
import type { PartialPriceTable, PriceTable as Prices } from "@/lib/print/pricing";
import { driveFolderUrl } from "@/lib/drive/naming";
import { driveFiled, hasReached } from "@/lib/print/types";
import type {
  Batch,
  Category,
  CropFrame,
  MockupRotation,
  NormRect,
  PosterJob,
  ProductImageRef,
  SizeId,
} from "@/lib/print/types";

export function ReviewScreen({
  batch,
  job: initialJob,
  inheritedPrices,
  inheritedCompare,
  templates,
  library,
  position,
}: {
  batch: Batch;
  job: PosterJob;
  inheritedPrices: Prices;
  inheritedCompare: PartialPriceTable;
  templates: { id: string; name: string }[];
  library: LibraryOption[];
  position: {
    index: number;
    total: number;
    prevId: string | null;
    nextId: string | null;
  };
}) {
  const router = useRouter();
  const [job, setJob] = useState(initialJob);
  const [sizeId, setSizeId] = useState<SizeId>("A3");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** The quality viewer covers the page. A ref, so the shortcuts are off at once. */
  const covered = useRef(false);

  // Local edits, applied on save. Kept apart from `job` so an unsaved crop
  // drag never looks persisted when it is not.
  const [crops, setCrops] = useState(job.cropOverrides);
  // The shared crop every LINKED size follows; null = the AI's crop.
  const [cropFrame, setCropFrame] = useState<CropFrame | null>(
    job.cropFrame ?? null,
  );
  const [subject, setSubject] = useState(job.metadata?.subject ?? "");
  const [subtitle, setSubtitle] = useState(job.metadata?.subtitle ?? "");
  const [tags, setTags] = useState((job.metadata?.tags ?? []).join(", "));
  const [altText, setAltText] = useState(job.metadata?.altText ?? "");
  const [description, setDescription] = useState(
    job.metadata?.description ?? "",
  );
  /**
   * The collections this poster publishes into, MAIN FIRST.
   *
   * Held as handles rather than whole `Category` objects because the server
   * re-resolves them against live Shopify on save — sending back a snapshot
   * the browser has been holding for an hour would be the stale data the
   * batch endpoint already refuses.
   */
  const [categoryIds, setCategoryIds] = useState<string[]>(() =>
    categoriesFor(job, batch).map((c) => c.id),
  );
  // Every collection that can be picked. Null while loading, so "none
  // available" and "not asked yet" stay distinguishable.
  const [available, setAvailable] = useState<Category[] | null>(null);

  const [selected, setSelected] = useState(
    job.selectedTemplateIds.length > 0
      ? job.selectedTemplateIds
      : job.mockups.map((m) => m.templateId),
  );
  // Default the gallery to every rendered mockup, so a poster nobody curates
  // still publishes with proper images rather than none.
  const [images, setImages] = useState<ProductImageRef[]>(() =>
    effectiveGallery(job),
  );

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/categories")
      .then((response) => response.json())
      .then((body) => {
        if (!cancelled) setAvailable(body.categories ?? []);
      })
      .catch(() => {
        if (!cancelled) setAvailable([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Bumped after every re-render. A re-render rewrites the files at the SAME
   * paths, so without this the <img> src never changes and the browser keeps
   * showing the old mockups — which looks exactly like the change did nothing.
   */
  const [renderVersion, setRenderVersion] = useState(0);

  const assetUrl = useCallback(
    (relPath: string) =>
      `/api/assets/${job.batchId}/${job.id}/${relPath}?v=${renderVersion}`,
    [job.batchId, job.id, renderVersion],
  );

  const source = job.probe
    ? { width: job.probe.width, height: job.probe.height }
    : { width: 1000, height: 1400 };

  const body = useCallback(
    () => ({
      metadata: {
        subject,
        subtitle,
        tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
        altText,
        description,
      },
      cropOverrides: crops,
      cropFrame,
      categoryIds,
      selectedTemplateIds: selected,
      images,
    }),
    [
      subject,
      subtitle,
      tags,
      altText,
      description,
      crops,
      cropFrame,
      categoryIds,
      selected,
      images,
    ],
  );

  const patch = useCallback(
    async (payload: Record<string, unknown>, label: string) => {
      setBusy(label);
      setMessage(null);
      try {
        const response = await fetch(
          `/api/batches/${job.batchId}/jobs/${job.id}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        // Parsed defensively: a missing route answers with an HTML 404 page,
        // and the raw "Unexpected token '<'" told nobody what went wrong.
        const result = (await response.json().catch(() => null)) as {
          job?: PosterJob;
          error?: string;
        } | null;
        if (!response.ok || !result?.job) {
          setMessage(
            result?.error ??
              `Save failed (HTTP ${response.status}). If this keeps happening, restart the Studio server.`,
          );
          return null;
        }
        setJob(result.job);
        return result.job as PosterJob;
      } catch (cause) {
        setMessage(cause instanceof Error ? cause.message : String(cause));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [job.batchId, job.id],
  );

  const save = useCallback(async () => {
    if (await patch(body(), "save")) setMessage("Saved");
  }, [patch, body]);

  async function rerender() {
    // Saved first: re-render reads the job from disk, so unsaved crop changes
    // would otherwise be silently ignored.
    if (!(await patch(body(), "rerender"))) return;
    await renderAgain();
  }

  /**
   * Turn the poster in its mockups, for artwork supplied on its side. Saves
   * and re-renders straight away — the mockups on screen are the whole point
   * of the control, and leaving the old ones up would look like it did nothing.
   */
  async function rotateMockups(rotation: MockupRotation) {
    if (busy !== null || rotation === (job.mockupRotation ?? 0)) return;
    if (!(await patch({ ...body(), mockupRotation: rotation }, "rerender"))) {
      return;
    }
    await renderAgain();
  }

  async function renderAgain() {
    setBusy("rerender");
    try {
      const response = await fetch(
        `/api/batches/${job.batchId}/jobs/${job.id}/rerender`,
        { method: "POST" },
      );
      // Parsed defensively: if the route itself is missing, the server answers
      // with an HTML 404 page, and `response.json()` throwing used to swallow
      // the failure — the button just stopped spinning and nothing changed.
      const result = (await response.json().catch(() => null)) as {
        job?: PosterJob;
        error?: string;
      } | null;
      if (!response.ok || !result?.job) {
        setMessage(
          result?.error ??
            `Re-render failed (HTTP ${response.status}). Mockups were not updated.`,
        );
      } else {
        setJob(result.job);
        setRenderVersion((v) => v + 1);
        setMessage("Re-rendered");
      }
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  /**
   * Throw the crop away and ask the AI again — propose, average across sizes,
   * review. Replaces any hand-placed crop, which is why it asks first.
   */
  async function recrop() {
    if (
      !confirm(
        "Re-crop this poster with the AI?\n\nA new crop is proposed for every size, " +
          "checked by a second model, and the poster is re-rendered. Any crop you " +
          "placed by hand is replaced.",
      )
    ) {
      return;
    }
    setBusy("recrop");
    setMessage(null);
    try {
      const response = await fetch(
        `/api/batches/${job.batchId}/jobs/${job.id}/recrop`,
        { method: "POST" },
      );
      const result = (await response.json().catch(() => null)) as {
        job?: PosterJob;
        error?: string;
      } | null;
      if (!response.ok || !result?.job) {
        setMessage(result?.error ?? `Re-crop failed (HTTP ${response.status}).`);
        return;
      }
      setJob(result.job);
      setCrops(result.job.cropOverrides);
      setCropFrame(result.job.cropFrame ?? null);
      setRenderVersion((v) => v + 1);
      const review = result.job.aiCrop?.review;
      setMessage(
        review?.status === "flagged"
          ? `Re-cropped — the reviewer is still unhappy: ${review.notes}`
          : "Re-cropped",
      );
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  /** Ask Gemini for a new title (subject + subtitle) or description. */
  async function regenerate(field: "title" | "description") {
    if (
      field === "title" &&
      job.shopify?.productId &&
      !confirm(
        "This poster is already on Shopify.\n\nThe new title goes live when you " +
          "republish, and if the subject changes it gets that subject's next free " +
          "number. Continue?",
      )
    ) {
      return;
    }
    setBusy(`regen-${field}`);
    setMessage(null);
    try {
      const response = await fetch(`/api/batches/${job.batchId}/regenerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ field, jobIds: [job.id], includePublished: true }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) {
        setMessage(result?.error ?? "Could not regenerate.");
        return;
      }
      if (result.failed) {
        setMessage(result.failures?.[0] ?? "Gemini did not answer.");
        return;
      }
      const fresh = (result.jobs as PosterJob[] | undefined)?.find(
        (j) => j.id === job.id,
      );
      if (!fresh?.metadata) {
        setMessage("Nothing to regenerate — run the batch first.");
        return;
      }
      setJob(fresh);
      if (field === "title") {
        setSubject(fresh.metadata.subject);
        setSubtitle(fresh.metadata.subtitle ?? "");
      } else {
        setDescription(fresh.metadata.description);
      }
      setMessage(
        field === "title"
          ? `New title: ${fresh.metadata.subject}`
          : "New description written",
      );
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  const go = useCallback(
    (id: string | null) => {
      if (id) router.push(`/batches/${job.batchId}/jobs/${id}`);
    },
    [router, job.batchId],
  );

  const approve = useCallback(async () => {
    if (!(await patch({ ...body(), approved: true }, "approve"))) return;
    // Straight on to the next poster: approving twenty in a row should not
    // mean twenty round trips through the batch list.
    if (position.nextId) go(position.nextId);
    else router.push(`/batches/${job.batchId}`);
  }, [patch, body, position.nextId, go, router, job.batchId]);

  async function fileToDrive() {
    if (!(await patch(body(), "drive"))) return;
    setBusy("drive");
    try {
      const response = await fetch(
        `/api/batches/${job.batchId}/jobs/${job.id}/drive`,
        { method: "POST" },
      );
      const result = (await response.json().catch(() => null)) as {
        job?: PosterJob;
        files?: number;
        error?: string;
      } | null;
      if (!response.ok || !result?.job) {
        setMessage(
          result?.error ?? `Drive upload failed (HTTP ${response.status}).`,
        );
      } else {
        setJob(result.job);
        setMessage(`Filed ${result.files} files to Drive`);
      }
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (
      !confirm(
        `Remove "${job.sourceName}" from this batch?\n\nDeletes the local files. Anything already published to Shopify or filed to Drive stays where it is.`,
      )
    ) {
      return;
    }
    setBusy("delete");
    await fetch(`/api/batches/${job.batchId}/jobs/${job.id}`, {
      method: "DELETE",
    });
    router.push(`/batches/${job.batchId}`);
  }

  /**
   * Keyboard shortcuts. Reviewing a batch is a repetitive two-key job —
   * glance, approve, next — and reaching for the mouse each time is most of
   * the effort.
   */
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // The quality viewer has the key, or covers this page: "a" there must not
      // approve a poster nobody can see.
      if (event.defaultPrevented || covered.current) return;
      const target = event.target as HTMLElement | null;
      // Never hijack a key while someone is typing into a field.
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "j" || event.key === "ArrowRight") go(position.nextId);
      else if (event.key === "k" || event.key === "ArrowLeft") go(position.prevId);
      else if (event.key === "a") void approve();
      else if (event.key === "s") void save();
      else return;

      event.preventDefault();
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, position.nextId, position.prevId, approve, save]);

  /**
   * The collections as they stand in this form, main first — not what is on
   * the job, so the title preview and the tag list move as soon as a chip is
   * clicked rather than after a save.
   */
  const chosen = (available ?? [])
    .filter((c) => categoryIds.includes(c.id))
    .sort((a, b) => categoryIds.indexOf(a.id) - categoryIds.indexOf(b.id));
  // Falls back to the job's stored snapshot while the live list is loading,
  // so the title does not flash an em dash on every page load.
  const main = chosen[0] ?? categoriesFor(job, batch)[0] ?? null;

  const previewTitle =
    subject && main
      ? formatTitle(
          { subject, sequence: job.metadata?.sequence ?? 1, subtitle },
          main,
        )
      : "—";

  const orientation = productOrientation(job);
  // Exactly what the publisher will add, from the same function it calls —
  // so what is shown here cannot drift from what goes to Shopify.
  const autoTags = requiredTagsFor({
    categories: chosen.length > 0 ? chosen : categoriesFor(job, batch),
    orientation,
    kind: job.kind,
  });
  const manualTags = tags.split(",").map((t) => t.trim()).filter(Boolean);
  // Only the ones actually missing — a tag the model already wrote is not
  // listed twice.
  const addedTags = missingTags(manualTags, autoTags);

  /** Toggle a collection on or off. The first one clicked becomes the main. */
  function toggleCategory(id: string) {
    setCategoryIds((current) =>
      current.includes(id)
        ? current.filter((c) => c !== id)
        : [...current, id],
    );
  }

  /** Promote a collection to main — it is the one whose name ends the title,
   *  so it is worth being able to change without unpicking the rest. */
  function makeMain(id: string) {
    setCategoryIds((current) => [id, ...current.filter((c) => c !== id)]);
  }

  const lowRes = job.assets.some((a) => a.sizeId === sizeId && a.lowRes);
  const sourceDpi = job.probe?.sourceDpiBySize?.[sizeId];
  const tooSmall = sizesTooBigFor(job.probe).includes(sizeId);
  // The crop as it stands in this form — unsaved drags included — resolved by
  // the same function the renderer uses.
  const cropState = { ...job, cropOverrides: crops, cropFrame };
  const resolved = resolveCrop(cropState, sizeId, source);
  const aspect = cropTargetAspect(job, sizeId);
  const linked = !crops[sizeId];
  const currentFrame = linked
    ? (cropFrame ?? job.aiCrop?.frame ?? frameFromRect(resolved.rect, source, aspect))
    : frameFromRect(resolved.rect, source, aspect);
  const aiReview = job.aiCrop?.review;

  /**
   * A drag on the editor. On a linked size it moves the SHARED crop, so every
   * linked size follows; on an unlinked size it moves only that size.
   *
   * Only the axis that actually moved is taken from the rect. The other one
   * may be pinned against the image edge for THIS shape while another shape
   * still has room — copying it across would snap the others back to centre.
   */
  function moveCrop(rect: NormRect) {
    if (!linked) {
      setCrops({ ...crops, [sizeId]: rect });
      return;
    }
    const before = resolved.rect;
    setCropFrame({
      cx: Math.abs(rect.x - before.x) > 1e-9 ? rect.x + rect.width / 2 : currentFrame.cx,
      cy: Math.abs(rect.y - before.y) > 1e-9 ? rect.y + rect.height / 2 : currentFrame.cy,
      scale: currentFrame.scale,
    });
  }

  function zoomCrop(scale: number) {
    const frame = { ...currentFrame, scale };
    if (linked) setCropFrame(frame);
    else setCrops({ ...crops, [sizeId]: rectFromFrame(frame, source, aspect) });
  }

  function unlinkSize() {
    setCrops({ ...crops, [sizeId]: resolved.rect });
  }

  function linkSize() {
    const next = { ...crops };
    delete next[sizeId];
    setCrops(next);
  }
  const published = Boolean(job.shopify?.productId);

  return (
    <main className="mx-auto w-full max-w-7xl px-6 py-8">
      <PageHeader
        eyebrow={<BackLink href={`/batches/${job.batchId}`}>{batch.name}</BackLink>}
        title={job.metadata?.subject || job.sourceName}
        meta={
          <>
            <span className="truncate text-ink-400">{job.sourceName}</span>
            {job.metadata?.source === "fallback" ? (
              <Badge tone="warn">AI unavailable — check the title</Badge>
            ) : null}
            {job.probe?.upscaled ? <Badge tone="warn">upscaled</Badge> : null}
            {job.probe && job.probe.coverage < 0.5 ? (
              <Badge tone="warn">
                {Math.round(job.probe.coverage * 100)}% of artwork used
              </Badge>
            ) : null}
            {/* The one thing about a poster that is invisible in its title,
                and the thing the whole landscape placement path turns on. */}
            <Badge>{ORIENTATION_TAGS[orientation].toLowerCase()}</Badge>
            {/* On a FIXED batch the model's pick is a suggestion and nothing
                more: moving a product changes its title suffix, and doing
                that silently would be worse than the occasional misfile. An
                auto batch has already applied it, so there is nothing to
                disagree with. */}
            {batch.category &&
            job.metadata?.suggestedCategoryId &&
            job.metadata.suggestedCategoryId !== batch.category.id ? (
              <Badge
                tone="warn"
                title={`The model thinks this belongs in "${job.metadata.suggestedCategoryId}" rather than ${batch.category.label}.`}
              >
                maybe {job.metadata.suggestedCategoryId}?
              </Badge>
            ) : null}
            {isAutoBatch(batch) && categoryIds.length === 0 ? (
              <Badge tone="warn">not filed — pick a collection</Badge>
            ) : null}
            {published ? <Badge tone="ok">published</Badge> : null}
            {driveFiled(job) && job.drive ? (
              <a
                href={driveFolderUrl(job.drive.folderId)}
                target="_blank"
                rel="noreferrer"
                title="Open this poster's Drive folder"
              >
                <Badge tone="ok">on Drive ↗</Badge>
              </a>
            ) : job.drivePending ? (
              <Badge tone="neutral" title={job.driveError?.message ?? "Waiting to upload"}>
                {job.driveError ? "Drive · retrying" : "Drive · queued"}
              </Badge>
            ) : job.driveError ? (
              <Badge tone="danger" title={job.driveError.message}>
                not on Drive
              </Badge>
            ) : null}
          </>
        }
        actions={
          <>
            {position.total > 1 ? (
              <span className="flex items-center gap-1">
                <Button
                  size="sm"
                  onClick={() => go(position.prevId)}
                  disabled={!position.prevId}
                  title="Previous (K)"
                >
                  ←
                </Button>
                <span className="tnum px-1 text-xs text-ink-400">
                  {position.index + 1} / {position.total}
                </span>
                <Button
                  size="sm"
                  onClick={() => go(position.nextId)}
                  disabled={!position.nextId}
                  title="Next (J)"
                >
                  →
                </Button>
              </span>
            ) : null}
            <Button variant="danger" size="sm" onClick={remove} disabled={busy !== null}>
              Delete
            </Button>
          </>
        }
      />

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        {/* ── Left: crop and mockups ──────────────────────────────────── */}
        <div className="space-y-6">
          <Section
            title="Crop"
            action={
              <span className="flex flex-wrap items-center justify-end gap-2">
                {lowRes ? <Badge tone="danger">below 250dpi</Badge> : null}
                {sourceDpi !== undefined && sourceDpi < DPI_FLOOR ? (
                  <Badge
                    tone={tooSmall ? "danger" : "neutral"}
                    title="Real detail in the original at this size, before upscaling"
                  >
                    {tooSmall
                      ? `original too small: ${sourceDpi}dpi`
                      : `original ${sourceDpi}dpi`}
                  </Badge>
                ) : null}
                <CropSourceBadge
                  source={resolved.source}
                  review={aiReview}
                  reason={job.aiCrop?.reason}
                />
                {linked && cropFrame ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setCropFrame(null)}
                    title="Drop your adjustment and go back to the AI's crop, on every linked size"
                  >
                    Reset to AI
                  </Button>
                ) : null}
                {linked ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={unlinkSize}
                    title="Give this size its own crop, independent of the others"
                  >
                    Unlink this size
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={linkSize}
                    title="Drop this size's own crop and follow the shared one again"
                  >
                    Link to all sizes
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={recrop}
                  disabled={busy !== null || !job.probe}
                  title="Ask the AI for a fresh crop at every size, checked by a second model"
                >
                  {busy === "recrop" ? "Re-cropping…" : "Re-crop with AI"}
                </Button>
                <Segmented
                  size="sm"
                  value={sizeId}
                  onChange={setSizeId}
                  options={sizesFor(job.kind).map((s) => ({
                    value: s.id,
                    // Marks sizes with their own crop, so it is visible
                    // without clicking through each one.
                    label: crops[s.id] ? `${s.label} · own` : s.label,
                  }))}
                />
              </span>
            }
          >
            <Card className="overflow-hidden p-2">
              <CropEditor
                imageUrl={assetUrl("master.png")}
                source={source}
                kind={job.kind}
                focal={job.focal}
                rect={resolved.rect}
                onChange={moveCrop}
              />
            </Card>
            <label className="mt-2 flex items-center gap-2 text-xs text-ink-500">
              <span className="w-10">Zoom</span>
              <input
                type="range"
                min={0.5}
                max={1}
                step={0.01}
                value={currentFrame.scale}
                onChange={(e) => zoomCrop(Number(e.target.value))}
                className="w-48 accent-[var(--color-accent-600)]"
              />
              <span className="tnum w-10 text-ink-400">
                {Math.round(currentFrame.scale * 100)}%
              </span>
              {currentFrame.scale < 0.999 ? (
                <button
                  type="button"
                  onClick={() => zoomCrop(1)}
                  className="text-ink-400 underline hover:text-ink-700"
                >
                  full
                </button>
              ) : null}
            </label>
            {aiReview && resolved.source === "ai" && aiReview.notes ? (
              <p className="mt-1 text-xs text-ink-500">
                <span className="text-ink-400">Reviewer:</span> {aiReview.notes}
              </p>
            ) : null}
            <p className="mt-2 text-xs text-ink-400">
              Drag to reposition; the box is locked to this size&rsquo;s aspect
              ratio.{" "}
              {linked
                ? "Linked: moving it moves every linked size."
                : "Unlinked: this size has its own crop."}{" "}
              Save &amp; re-render to apply.
              {job.kind === "split3"
                ? " Vertical lines mark where the three panels divide."
                : ""}
              {job.focal?.source === "gemini"
                ? " The dashed box is what the model identified as the subject."
                : ""}
            </p>
          </Section>

          {job.probe ? (
            <Section
              title="Print quality"
              action={
                hasReached(job.stage, "upscaled") ? (
                  <Badge
                    title={
                      job.probe.upscaled
                        ? "The original was too small or too soft for print, so its detail was redrawn"
                        : "The original already had enough detail for every size"
                    }
                  >
                    {job.probe.upscaled ? "AI upscaled" : "original, not upscaled"}
                  </Badge>
                ) : null
              }
            >
              <QualityViewer
                src={assetUrl("master.png")}
                alt={job.metadata?.altText || job.sourceName}
                onCover={(covering) => {
                  covered.current = covering;
                }}
              />
              <p className="mt-2 text-xs text-ink-400">
                The full-size image every print is cut from, before cropping. Double-click to
                jump to 100%, drag to move, Ctrl + scroll to zoom (just scroll in full screen).
              </p>
            </Section>
          ) : null}

          {job.mockups.length > 0 ? (
            <Section
              title="Mockups"
              action={
                // Split sets hang as three upright sheets; nothing to turn.
                job.kind !== "split3" ? (
                  <span className="flex items-center gap-2">
                    <span className="text-xs text-ink-400">Rotate poster</span>
                    <Segmented<`${MockupRotation}`>
                      size="sm"
                      value={`${job.mockupRotation ?? 0}`}
                      onChange={(value) =>
                        void rotateMockups(Number(value) as MockupRotation)
                      }
                      options={[
                        { value: "0", label: "0°" },
                        { value: "90", label: "↻ 90°" },
                        { value: "180", label: "180°" },
                        { value: "270", label: "↺ 90°" },
                      ]}
                    />
                  </span>
                ) : null
              }
            >
              <div className="grid grid-cols-2 gap-3">
                {job.mockups.map((mockup) => (
                  <Card key={mockup.templateId} className="overflow-hidden">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={assetUrl(mockup.relPath)}
                      alt={mockup.templateId}
                      className="w-full"
                    />
                    <p className="truncate px-2.5 py-1.5 text-xs text-ink-400">
                      {mockup.templateId}
                    </p>
                  </Card>
                ))}
              </div>
            </Section>
          ) : null}
        </div>

        {/* ── Right: metadata, gallery, prices ────────────────────────── */}
        <div className="space-y-6">
          <Section
            title="Product title"
            action={
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void regenerate("title")}
                disabled={busy !== null || !job.metadata}
                title="Ask Gemini for a new subject and subtitle"
              >
                {busy === "regen-title" ? "Regenerating…" : "↻ Regenerate"}
              </Button>
            }
          >
            <div className="space-y-2.5">
              <Field label="Subject">
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Spider Man"
                />
              </Field>
              <Field
                label="Subtitle"
                hint="Only for a specific album or storyline. Usually blank."
              >
                <Input
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  placeholder="Star Boy"
                />
              </Field>
              <div className="rounded-md bg-paper-100 px-2.5 py-2">
                <p className="text-sm font-medium text-ink-900">{previewTitle}</p>
                <p className="mt-0.5 text-[11px] text-ink-400">
                  The number is assigned at publish from the live catalogue.
                </p>
              </div>
            </div>
          </Section>

          <Section title="Collections">
            {available === null ? (
              <p className="text-xs text-ink-400">Loading collections…</p>
            ) : available.length === 0 ? (
              <p className="text-xs text-warn-700">
                Could not read collections from Shopify. This poster will
                publish into {main?.label ?? "nothing"}.
              </p>
            ) : (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {available.map((option) => {
                    const picked = categoryIds.includes(option.id);
                    const isMain = main?.id === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        // A picked chip promotes rather than un-picking:
                        // choosing the main collection is the frequent edit,
                        // and unpicking is one more click away on the ×.
                        onClick={() =>
                          picked ? makeMain(option.id) : toggleCategory(option.id)
                        }
                        title={
                          isMain
                            ? "The main collection — its name ends the title."
                            : picked
                              ? "Click to make this the main collection."
                              : "Click to add this collection."
                        }
                        className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                          isMain
                            ? "border-accent-500 bg-accent-500 text-white"
                            : picked
                              ? "border-accent-500 bg-paper-200 text-ink-800"
                              : "border-paper-300 bg-paper-100 text-ink-500 hover:border-paper-400"
                        }`}
                      >
                        {isMain ? "★ " : ""}
                        {option.label}
                        {picked && !isMain ? (
                          <span
                            role="button"
                            tabIndex={-1}
                            aria-label={`Remove ${option.label}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleCategory(option.id);
                            }}
                            className="ml-1 text-ink-400 hover:text-danger-700"
                          >
                            ×
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-xs text-ink-400">
                  {categoryIds.length === 0
                    ? "Not filed anywhere — publishing will stop and ask."
                    : main
                      ? `★ ${main.label} names the product; the rest add their tag so it shows up there too.`
                      : null}
                </p>
              </>
            )}
          </Section>

          <Section title="Tags">
            <Input
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder="Spider Man, Movies"
            />
            {/* Shown rather than described, because these are the tags with
                consequences: every collection here is keyed on one, so a
                product missing its tag is live and appears nowhere. */}
            {addedTags.length > 0 ? (
              <p className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-ink-400">
                <span>added on publish:</span>
                {addedTags.map((tag) => (
                  <code
                    key={tag}
                    className="rounded bg-paper-200 px-1 font-mono text-ink-700"
                  >
                    {tag}
                  </code>
                ))}
              </p>
            ) : (
              <p className="mt-1.5 text-xs text-ink-400">
                Every tag this needs is already here.
              </p>
            )}
          </Section>

          <Section title="Alt text">
            <Textarea
              value={altText}
              onChange={(e) => setAltText(e.target.value)}
              rows={2}
              maxLength={125}
              placeholder="Spider-Man swinging between skyscrapers at sunset"
            />
          </Section>

          <Section
            title="Description"
            action={
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void regenerate("description")}
                disabled={busy !== null || !job.metadata}
                title="Ask Gemini for a new description"
              >
                {busy === "regen-description" ? "Regenerating…" : "↻ Regenerate"}
              </Button>
            }
          >
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={5}
              maxLength={600}
              placeholder="High-definition wall poster of Spider Man, printed on thick matte paper for sharp detail and rich colour…"
            />
            <p className="mt-1 text-xs text-ink-400">
              The product page&rsquo;s opening paragraph, written by Gemini
              for this poster. Blank falls back to a plain line built from
              the subject.
            </p>
          </Section>

          <Section title="Product images">
            <GalleryEditor
              mockups={job.mockups}
              library={library}
              value={images}
              onChange={setImages}
              assetUrl={assetUrl}
            />
          </Section>

          {templates.length > 0 ? (
            <Section title="Render with">
              <div className="space-y-1">
                {templates.map((template) => (
                  <label
                    key={template.id}
                    className="flex cursor-pointer items-center gap-2 text-sm text-ink-600"
                  >
                    <input
                      type="checkbox"
                      checked={selected.includes(template.id)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, template.id]
                            : selected.filter((id) => id !== template.id),
                        )
                      }
                      className="accent-[var(--color-accent-600)]"
                    />
                    {template.name}
                  </label>
                ))}
              </div>
            </Section>
          ) : null}

          <Section title="Prices">
            <PriceTable
              sizes={sizesFor(job.kind)}
              values={job.priceOverrides}
              compareValues={job.compareAtOverrides}
              inherited={inheritedPrices}
              inheritedCompare={inheritedCompare}
              emptyMeans="Blank uses the batch or dashboard price shown in grey."
            />
          </Section>
        </div>
      </div>

      {/* Sticky action bar: approving is the whole point of this screen, so it
          must never be scrolled off. */}
      <div className="sticky bottom-0 mt-8 -mx-6 border-t border-paper-200 bg-paper-50/90 px-6 py-3 backdrop-blur">
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={save} disabled={busy !== null}>
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
          <Button onClick={rerender} disabled={busy !== null}>
            {busy === "rerender" ? "Rendering…" : "Save & re-render"}
          </Button>
          <Button onClick={fileToDrive} disabled={busy !== null}>
            {busy === "drive" ? "Filing…" : driveFiled(job) ? "Re-file to Drive" : "File to Drive"}
          </Button>

          <Button
            variant="primary"
            onClick={approve}
            disabled={busy !== null}
            className="ml-auto"
          >
            {busy === "approve"
              ? "Approving…"
              : position.nextId
                ? "Approve & next"
                : "Approve"}
          </Button>

          {message ? (
            <span
              key={message}
              className="animate-fade-rise w-full text-xs text-ink-500 sm:w-auto"
            >
              {message}
            </span>
          ) : (
            <span className="hidden text-[11px] text-ink-400 sm:inline">
              J / K to move · A to approve · S to save
            </span>
          )}
        </div>
      </div>
    </main>
  );
}

/** Where the crop on screen came from, and what the reviewer made of it. */
function CropSourceBadge({
  source,
  review,
  reason,
}: {
  source: ReturnType<typeof resolveCrop>["source"];
  review: NonNullable<PosterJob["aiCrop"]>["review"] | undefined;
  reason: string | undefined;
}) {
  if (source === "unlinked") return <Badge tone="neutral">own crop</Badge>;
  if (source === "manual") return <Badge tone="neutral">adjusted</Badge>;
  if (source === "legacy") {
    return (
      <Badge
        tone="neutral"
        title="Cropped by the old per-size AI. Re-crop for a reviewed crop shared by every size."
      >
        old AI crop
      </Badge>
    );
  }
  if (source === "auto") {
    return (
      <Badge tone="neutral" title="No AI crop yet — centred on the subject.">
        auto
      </Badge>
    );
  }
  const title = [reason, review?.notes && `Reviewer: ${review.notes}`]
    .filter(Boolean)
    .join("\n");
  switch (review?.status) {
    case "approved":
      return <Badge tone="ok" title={title}>AI crop · reviewed ✓</Badge>;
    case "corrected":
      return <Badge tone="ok" title={title}>AI crop · fixed by reviewer</Badge>;
    case "flagged":
      return <Badge tone="danger" title={title}>AI crop · check it</Badge>;
    default:
      return <Badge tone="warn" title={title}>AI crop · unreviewed</Badge>;
  }
}
