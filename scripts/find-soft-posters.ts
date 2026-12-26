/**
 * List the posters whose print files on Google Drive are blurred.
 *
 *   npm run find:soft            check the posters with a large original
 *   npm run find:soft -- --all   check every poster
 *
 * Until December 2026 a large original that had been blown up elsewhere passed
 * for a sharp one, so it was filed without going through the upscale model
 * (see `measureOversize`). This looks at the print file itself rather than
 * guessing from the original: a file that holds a third of the detail its size
 * allows was never upscaled, whatever the reason.
 *
 * Read-only: changes nothing on Drive or in Shopify. One print file per poster
 * (A4, the smallest that tells the two apart) is downloaded to the temp folder,
 * measured and deleted. The list goes to workspace/soft-posters.json.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { measureOversize } from "@/lib/image/detail";
import { DPI_FLOOR, dpiFor } from "@/lib/print/sizes";

const API = "https://www.googleapis.com/drive/v3/files";
const AT_ONCE = 4;
const ALL = process.argv.includes("--all");

type DriveFile = {
  id: string;
  name: string;
  size?: string;
  parents?: string[];
  imageMediaMetadata?: { width?: number; height?: number };
};

async function env(name: string): Promise<string> {
  const raw = await readFile(".env.local", "utf8");
  const value = raw.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1].trim();
  if (!value) throw new Error(`Missing ${name} in .env.local`);
  return value;
}

let token: { value: string; expiresAt: number } | null = null;

/** Refreshed but not saved back: the running app owns the token file. */
async function accessToken(): Promise<string> {
  if (token && token.expiresAt - 120_000 > Date.now()) return token.value;
  const saved = JSON.parse(await readFile("workspace/drive-token.json", "utf8"));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      refresh_token: saved.refreshToken,
      client_id: await env("GOOGLE_OAUTH_CLIENT_ID"),
      client_secret: await env("GOOGLE_OAUTH_CLIENT_SECRET"),
      grant_type: "refresh_token",
    }),
  });
  if (!response.ok) throw new Error("Google Drive is not connected. Connect it in Studio first.");
  const body = await response.json();
  token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return token.value;
}

async function get(url: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await accessToken()}` },
        signal: AbortSignal.timeout(5 * 60_000),
      });
      if (response.ok) return response;
      throw new Error(`Drive answered ${response.status} ${response.statusText}`);
    } catch (cause) {
      if (attempt === 3) throw cause;
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

async function list(query: string, fields: string): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q: `${query} and trashed = false`,
      fields: `nextPageToken,files(${fields})`,
      pageSize: "1000",
      ...(pageToken ? { pageToken } : {}),
    });
    const page = await (await get(`${API}?${params}`)).json();
    files.push(...page.files);
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return files;
}

const [folders, originals, singles, panels] = await Promise.all([
  list("mimeType = 'application/vnd.google-apps.folder'", "id,name"),
  list("name contains 'original' and mimeType contains 'image/'", "id,name,parents,imageMediaMetadata"),
  list("name = 'A4.png' and mimeType = 'image/png'", "id,name,size,parents"),
  list("name = 'A4-p2.png' and mimeType = 'image/png'", "id,name,size,parents"),
]);

const folderName = new Map(folders.map((f) => [f.id, f.name]));
const printIn = new Map([...singles, ...panels].map((f) => [f.parents?.[0], f]));

const posters = originals
  .filter((original) => original.name.startsWith("original."))
  .map((original) => {
    const folderId = original.parents?.[0] ?? "";
    const { width = 0, height = 0 } = original.imageMediaMetadata ?? {};
    const print = printIn.get(folderId);
    const split = print?.name === "A4-p2.png";
    // What the old check went by. Under the floor it always went to the model.
    const pixelDpi = dpiFor("A3", split ? { width: width / 3, height } : { width, height });
    return { title: folderName.get(folderId) ?? folderId, folderId, width, height, split, pixelDpi, print };
  });

const unknown = posters.filter((p) => !p.print);
const toCheck = posters.filter((p) => p.print && (ALL || !p.width || p.pixelDpi >= DPI_FLOOR));
const mb = toCheck.reduce((sum, p) => sum + Number(p.print!.size ?? 0), 0) / 1e6;
console.log(
  `${posters.length} posters on Drive, checking ${toCheck.length} (about ${Math.round(mb)} MB to download)`,
);

const dir = await mkdtemp(join(tmpdir(), "soft-posters-"));
const soft: { title: string; link: string; original: string; split: boolean; oversize: number }[] = [];
const failed: { title: string; error: string }[] = [];
let done = 0;

async function worker(queue: typeof toCheck) {
  for (let poster = queue.shift(); poster; poster = queue.shift()) {
    const path = join(dir, `${poster.print!.id}.png`);
    try {
      const response = await get(`${API}/${poster.print!.id}?alt=media`);
      await writeFile(path, Buffer.from(await response.arrayBuffer()));
      const oversize = await measureOversize(path);
      if (oversize > 1) {
        soft.push({
          title: poster.title,
          link: `https://drive.google.com/drive/folders/${poster.folderId}`,
          original: `${poster.width}x${poster.height}`,
          split: poster.split,
          oversize,
        });
      }
    } catch (cause) {
      failed.push({ title: poster.title, error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      await rm(path, { force: true });
    }
    if (++done % 10 === 0) console.log(`${done}/${toCheck.length} checked, ${soft.length} soft`);
  }
}

const queue = [...toCheck];
await Promise.all(Array.from({ length: AT_ONCE }, () => worker(queue)));
await rm(dir, { recursive: true, force: true });

soft.sort((a, b) => a.title.localeCompare(b.title));
await writeFile(
  "workspace/soft-posters.json",
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      posters: posters.length,
      checked: toCheck.length,
      soft,
      failed,
      noA4File: unknown.map((p) => p.title),
    },
    null,
    2,
  ),
);
console.log(`\n${soft.length} soft posters:`);
for (const p of soft) console.log(`  - ${p.title}${p.split ? " (split)" : ""}`);
if (failed.length) console.log(`\nCould not check ${failed.length}: ${failed.map((f) => f.title).join(", ")}`);
if (unknown.length) console.log(`\nNo A4 print file for ${unknown.length}`);
console.log("\nSaved to workspace/soft-posters.json");
