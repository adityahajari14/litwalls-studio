"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui";

/**
 * Re-crop every poster in the batch with the AI: a fresh proposal per print
 * shape, averaged into one crop, checked by a second model, re-rendered.
 *
 * Asks first because it replaces hand-placed crops and costs several Gemini
 * calls per poster.
 */
export function RecropButton({ batchId }: { batchId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  async function run() {
    if (
      !window.confirm(
        "Re-crop every poster in this batch with the AI?\n\n" +
          "Each poster gets a new crop for every size, checked by a second model, " +
          "and is re-rendered — replacing any crop placed by hand. Published " +
          "products change once you republish. Several Gemini calls per poster; " +
          "a large batch takes a while.",
      )
    ) {
      return;
    }
    setBusy(true);
    setMessage(null);
    setErrors([]);
    try {
      const response = await fetch(`/api/batches/${batchId}/recrop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body) {
        setMessage(body?.error ?? `Re-crop failed (HTTP ${response.status}).`);
        return;
      }
      const parts = [`${body.updated} re-cropped`];
      if (body.flagged) parts.push(`${body.flagged} flagged for a look`);
      if (body.skipped) parts.push(`${body.skipped} not processed yet`);
      if (body.failed) parts.push(`${body.failed} failed`);
      setMessage(parts.join(", "));
      setErrors(body.failures ?? []);
      router.refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={run} disabled={busy}>
        {busy ? "Re-cropping…" : "Re-crop all with AI"}
      </Button>
      {message ? (
        <span className="animate-fade-rise text-xs text-ink-600">{message}</span>
      ) : null}
      {errors.length > 0 ? (
        <ul className="animate-fade-rise w-full space-y-0.5 text-xs text-danger-700">
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
