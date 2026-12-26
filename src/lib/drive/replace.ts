import "server-only";

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { getAccessToken } from "@/lib/drive/auth";
import { ensureFolder, uploadFile } from "@/lib/drive/files";
import type { Result } from "@/lib/result";

/**
 * Swapping print files on Drive for better ones, keeping the old ones.
 *
 * The new file goes in under the old one's id, so the order folders' shortcuts
 * and every link to it stay right. The old one is copied first to a backup
 * folder that sits outside the posters' own, where nothing in Studio looks.
 */

const API = "https://www.googleapis.com/drive/v3";
const BACKUP_FOLDER = "Litwalls old print files (before the December 2026 sharpness fix)";

/** What has happened to one file, for picking up after a stop. */
export type ReplaceState = { id: string; oldSize: number; backupId?: string; replaced?: boolean };

export type Replacement = {
  file: { id: string; name: string; size?: string; md5Checksum?: string };
  localPath: string;
};

export function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** A Drive call that tries again on a dropped connection or a busy Drive. */
export async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        headers: { Authorization: `Bearer ${must(await getAccessToken())}`, ...init.headers },
        signal: AbortSignal.timeout(5 * 60_000),
      });
      if (response.ok) return response;
      throw new Error(`Drive answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    } catch (cause) {
      if (attempt === 4) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 3000 * 2 ** attempt));
    }
  }
}

/** One at a time: two at once would each make the folder they share. */
let folderLock: Promise<unknown> = Promise.resolve();
function backupFolder(name: string): Promise<string> {
  const next = folderLock.then(async () => {
    const root = must(await ensureFolder(BACKUP_FOLDER, "root"));
    return must(await ensureFolder(name, root));
  });
  folderLock = next.catch(() => undefined);
  return next;
}

/**
 * Replace files of one poster folder. `states`, by file name, is updated as it
 * goes and `save` called after every step; a file already replaced is skipped.
 */
export async function replaceKeepingOld(options: {
  folderId: string;
  title: string;
  files: Replacement[];
  states: Record<string, ReplaceState>;
  save: () => Promise<unknown>;
}): Promise<void> {
  const { folderId, title, states, save } = options;
  const files = options.files.filter(({ file }) => !states[file.name]?.replaced);

  // Every old file is safe before the first one is replaced.
  const wanting = files.filter(({ file }) => !states[file.name]?.backupId);
  if (wanting.length > 0) {
    const folder = await backupFolder(`${title} (${folderId.slice(-6)})`);
    for (const { file } of wanting) {
      const response = await driveFetch(`${API}/files/${file.id}/copy?fields=id,md5Checksum`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, parents: [folder] }),
      });
      const copy = (await response.json()) as { id: string; md5Checksum?: string };
      if (!copy.md5Checksum || copy.md5Checksum !== file.md5Checksum) {
        throw new Error(`the backup of ${file.name} is not the same file`);
      }
      states[file.name] = { id: file.id, oldSize: Number(file.size), backupId: copy.id };
      await save();
    }
  }

  for (const { file, localPath } of files) {
    must(
      await uploadFile({
        localPath,
        name: file.name,
        parentId: folderId,
        mimeType: "image/png",
        fileId: file.id,
      }),
    );
    const info = await (await driveFetch(`${API}/files/${file.id}?fields=md5Checksum`)).json();
    const md5 = createHash("md5").update(await readFile(localPath)).digest("hex");
    if (info.md5Checksum !== md5) throw new Error(`${file.name} did not arrive whole`);
    states[file.name].replaced = true;
    await save();
  }
}
