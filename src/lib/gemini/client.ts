import "server-only";

import sharp from "sharp";

import { err, ok, type Result } from "@/lib/result";

/**
 * The ONE place the Gemini wire format lives.
 *
 * Isolated deliberately. Google has already moved this API once — from
 * `generateContent` with `contents`/`parts`/`inline_data` to `interactions`
 * with `input` — and will move it again. Every caller goes through askGemini()
 * with a JSON schema, so the day the shape changes this is a one-file fix
 * rather than a grep across the pipeline.
 *
 * Returns a Result rather than throwing. A poster with no AI metadata is a
 * poster the human fills in by hand, not a dead batch.
 */

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";

/** Flash-Lite is ample for "identify this subject" and "find the subject". */
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

/**
 * Long edge to downscale to before sending.
 *
 * Never send a 5000px master: 1024px is plenty for both identification and
 * locating a subject, and it cuts token cost and latency by an order of
 * magnitude. Bounding boxes come back normalized, so shrinking the image
 * costs no precision in the coordinates.
 */
const MAX_EDGE = 1024;

/**
 * Every request has a deadline. Without one a stalled connection is only
 * given up on by the OS — seen live at over ten minutes for a single crop
 * review, holding the whole poster (and the batch behind it) hostage. A
 * timeout counts as a transient failure and is retried like a 503.
 */
const REQUEST_TIMEOUT_MS = 90_000;

export function geminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY);
}

export function defaultModel(): string {
  return process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

/** Downscale and re-encode for the API. */
export async function prepareImage(
  source: string | Buffer,
): Promise<{ data: string; mimeType: string }> {
  const buffer = await sharp(source)
    .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();

  return { data: buffer.toString("base64"), mimeType: "image/jpeg" };
}

export type AskOptions<T> = {
  prompt: string;
  image?: { data: string; mimeType: string };
  /** More images, sent after `image` in this order. */
  images?: { data: string; mimeType: string }[];
  /** Overrides GEMINI_MODEL for this one call. */
  model?: string;
  /** JSON Schema describing the expected reply. */
  schema: Record<string, unknown>;
  /** Called with the parsed reply; return null to reject a malformed shape. */
  parse: (value: unknown) => T | null;
  signal?: AbortSignal;
  /**
   * How many times to try before giving up. Defaults to 2 — one retry — which
   * is right while a human is watching a batch run. A bulk job that can simply
   * wait out a rate limit (regenerating a whole batch's text) asks for more.
   */
  maxAttempts?: number;
};

/**
 * The reply shape, verified against the live API.
 *
 * Text arrives at `steps[].content[].text`. The response also contains
 * `steps` of type "thought", which carry a signature and no content — those
 * must be skipped or the extracted text comes back empty.
 *
 * `output_text` and the older `candidates` shape are still checked first as a
 * cheap hedge: this is the part most likely to move under us, and tolerating
 * more than one shape costs nothing.
 */
type InteractionResponse = {
  output_text?: string;
  text?: string;
  steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
  candidates?: { content?: { parts?: { text?: string }[] } }[];
};

/**
 * Ask Gemini for structured JSON.
 *
 * Retries once on 429 or 5xx with a short backoff, then gives up. No more than
 * that: a human is watching, and a batch that silently spends three minutes
 * retrying is worse than one that returns a fallback and says so.
 */
export async function askGemini<T>(options: AskOptions<T>): Promise<Result<T>> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return err("GEMINI_API_KEY is not set");

  const input: unknown[] = [{ type: "text", text: options.prompt }];
  for (const image of [
    ...(options.image ? [options.image] : []),
    ...(options.images ?? []),
  ]) {
    input.push({
      type: "image",
      data: image.data,
      mime_type: image.mimeType,
    });
  }

  // The JSON Schema spreads DIRECTLY into response_format — verified against
  // the live API, which rejects `{type: "json_schema", json_schema: {...}}`
  // and lists its supported types in the error. Nesting the schema under a
  // `schema` key is accepted but silently returns an empty object, which is
  // the worse failure of the two because it looks like the model had nothing
  // to say.
  const body = JSON.stringify({
    model: options.model || defaultModel(),
    input,
    response_format: options.schema,
  });

  const maxAttempts = options.maxAttempts ?? 2;
  let waitMs = 2000;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(waitMs);
    const lastAttempt = attempt === maxAttempts - 1;

    let response: Response;
    try {
      response = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body,
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: "no-store",
      });
    } catch (cause) {
      if (!lastAttempt) continue;
      return err(
        `Gemini request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    if (response.status === 429 || response.status >= 500) {
      if (!lastAttempt) {
        // Honour the server's own Retry-After when it sends one; otherwise
        // back off exponentially, capped so one stubborn poster cannot stall
        // a run for minutes.
        const retryAfter = Number(response.headers.get("retry-after"));
        waitMs = Math.min(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 2000 * 2 ** (attempt + 1),
          30_000,
        );
        continue;
      }
      return err(`Gemini returned ${response.status} ${response.statusText}`);
    }

    if (!response.ok) {
      // 4xx other than rate limiting is a request problem, so retrying the
      // identical request would only waste time. Include the body — this is
      // the message that will tell a human the wire format moved again.
      const detail = await response.text().catch(() => "");
      return err(
        `Gemini returned ${response.status} ${response.statusText}. ${detail.slice(0, 300)}`,
      );
    }

    let payload: InteractionResponse;
    try {
      payload = (await response.json()) as InteractionResponse;
    } catch {
      return err("Gemini returned a non-JSON body");
    }

    const text = extractText(payload);
    if (!text) return err("Gemini returned an empty reply");

    const parsed = parseJson(text);
    if (parsed === null) {
      return err(`Gemini reply was not valid JSON: ${text.slice(0, 200)}`);
    }

    const value = options.parse(parsed);
    if (value === null) {
      // The reply itself, abridged: "did not match" alone gives no clue
      // whether the model misread the format or the parser is too strict.
      return err(
        `Gemini reply did not match the expected shape: ${text.slice(0, 200)}`,
      );
    }

    return ok(value);
  }

  return err(`Gemini request failed after ${maxAttempts} attempts`);
}

/**
 * Pull the model's text out of whichever response shape arrived.
 *
 * Tolerating more than one shape is deliberate: this is the part most likely
 * to change under us, and falling back costs nothing.
 */
export function extractText(payload: InteractionResponse): string | null {
  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text;
  }
  if (typeof payload.text === "string" && payload.text.trim()) {
    return payload.text;
  }

  // The shape the live API actually returns. Steps of type "thought" carry no
  // content, so they are skipped rather than treated as an empty reply.
  if (Array.isArray(payload.steps)) {
    const parts: string[] = [];
    for (const step of payload.steps) {
      for (const chunk of step.content ?? []) {
        if (chunk.type === "text" && typeof chunk.text === "string") {
          parts.push(chunk.text);
        }
      }
    }
    const joined = parts.join("").trim();
    if (joined) return joined;
  }

  const candidate = payload.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof candidate === "string" && candidate.trim() ? candidate : null;
}

/**
 * Parse JSON, tolerating a fenced code block.
 *
 * Even with a schema, models sometimes wrap output in ```json fences. Stripping
 * them is two lines and removes a whole class of spurious failures.
 */
function parseJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
