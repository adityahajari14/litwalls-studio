import "server-only";

import { utimes } from "node:fs/promises";
import { join } from "node:path";

/**
 * Make `next dev` list its routes again.
 *
 * Next lists them as soon as its file watcher has been quiet for 5 ms. When
 * reading the folders takes longer than that, the nested ones are missed and
 * answer 404 (`/api/orders/check`, `/api/drive/queue`) until some file under
 * src/app changes. A new timestamp on the icon counts as a change; its content
 * is not touched, and nobody has it open in an editor.
 */
export async function relistRoutes(): Promise<void> {
  const now = new Date();
  await utimes(join(process.cwd(), "src", "app", "icon.png"), now, now);
}
