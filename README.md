# Litwalls Studio

A local-only dashboard that turns a folder of poster artwork into published
Shopify products: crop to four print sizes, render room mockups, draft a title
matching the store's naming convention, file print-ready files to Google Drive,
and create the product with four priced size variants.

Sibling project to the `litwalls` storefront. **This is never deployed** — it
runs on one machine, on demand.

## Why it is a separate project

Studio needs an Admin token with `write_products`; the storefront deliberately
has one scoped to `write_files` only. Keeping them apart means the storefront
ships nothing it does not need, and no pipeline code, `sharp` binary, or
credential ever reaches production.

The cost is two constants that must agree across repos — the print size table
and the Admin API version. `npm run check:drift` reads them straight out of
`../litwalls` and fails the dev server if they diverge. See
`scripts/check-drift.mjs`.

## Setup

```bash
npm install
cp .env.example .env.local   # then fill it in
npm run dev
```

### 1. Shopify

Settings → Apps and sales channels → Develop apps → your app → Configuration →
Admin API scopes. Add `write_products` and `read_products` to the existing
`write_files`, save, then **reinstall** the app to issue a token.

> Reinstalling invalidates the previous token. The storefront uses it for
> custom-poster uploads, so paste the new value into **both**
> `litwalls/.env.local` and `litwalls-studio/.env.local` before moving on.

Copy `SHOPIFY_STORE_DOMAIN` and `SHOPIFY_STOREFRONT_ACCESS_TOKEN` from the
storefront's `.env.local` unchanged.

### 2. Gemini

[aistudio.google.com](https://aistudio.google.com) → Get API key. The free tier
is ample at this volume.

Studio runs without it: jobs fall back to a filename-derived subject and a
centre crop, badged in the review UI so you know what still needs a look.

### 3. Google Drive

[console.cloud.google.com](https://console.cloud.google.com) → new project →
enable the **Google Drive API** → OAuth consent screen (External; add yourself
as a test user) → Credentials → Create OAuth client ID → **Web application** →
authorised redirect URI:

```
http://localhost:3000/api/drive/callback
```

Studio authenticates **as you** rather than with a service account, because a
service account has no Drive storage quota of its own — its uploads either fail
or produce files owned by a robot that nobody can find in their own Drive.

Scope is `drive.file`, so Studio can only ever touch files it created.

## Layout

```
src/lib/print/      pure, shared with the browser — sizes, titles, split geometry
src/lib/pipeline/   server-only — the stage runner and job store
src/lib/image/      cropping, compositing, the perspective warp
src/lib/shopify/    Admin + Storefront clients, publishing, numbering
mockup-templates/   your room backgrounds (committed)
product-images/     reusable gallery images: size guide, quality info (committed)
workspace/          job state and rendered files (gitignored)
```

`workspace/` holds original artwork and the Google Drive refresh token. It is
gitignored and must stay that way.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Drift check, then the dashboard on :3000 |
| `npm test` | Pure-logic tests, run against a snapshot of the real catalogue |
| `npm run check:drift` | Verify mirrored constants still match `../litwalls` |
| `node scripts/refresh-titles.mjs` | Re-snapshot live product titles for the tests |
| `npm run check:drive-links` | Report every Shopify product without a working Drive folder link (read-only; `-- --strict` also fails on products Studio never made) |

## Drive links on products and orders

Each poster gets its own Drive folder, and once its print files are uploaded,
Studio writes the folder link to the product's `custom.drive_folder` metafield.
The metafield is pinned, so the link shows in Shopify admin on the product page.

To get the links onto every **order**, set up the Shopify Flow workflow in
[docs/shopify-flow-drive-links.md](docs/shopify-flow-drive-links.md). It runs
inside Shopify, so it works even while Studio is off.

The dashboard's **Old shared Drive folders** panel clears out the folders the
old uploader shared between posters. It only does that once every poster in a
folder has been moved to its own. Removed folders go to the Drive trash, where
they can be restored for 30 days.

## Orders: customer print files

The **Orders** page turns what customers bought into sheets for the print provider.
Nothing runs on its own: press **Check new orders** and Studio lists the last 45
days of Shopify orders that are not yet marked. Tick the ones to print together
and press **Start job**. Everything after that happens per job:

1. **New orders**: tick, then start a job (or add them to one whose sheets are not
   made yet).
2. **Jobs in progress**: Studio prepares the job's files one order at a time (the
   upscaler is the slow part, about a minute a photo). A second job waits its turn.
   When every order is ready, **Preview** shows the sheets and **Make sheets** makes
   them. Sheets never mix jobs.
3. **Finished jobs**: a **Download PDF** button for each paper size, as often as needed.
   **Delete job** throws the sheets away and sends the orders back to New orders, to be
   prepared from the start.

Cancelling a job sends its orders back to New orders and keeps the files already
made. A failed order holds its job up until you press **Retry**, take it out of the
job, or (for a line that can never be made) press **Print without this item**.
Orders finished before jobs existed are under **Earlier orders**.

- **Custom Poster** and **Custom Split Poster** lines are handled. Studio makes
  the size the customer bought and no other: `A4.png` for a poster, `A4-p1.png`
  to `A4-p3.png` for a split. The crop the customer chose is applied first, the
  photo is trimmed to the print's exact shape, and it is upscaled only if it
  needs it (same rules as the catalogue).
- Files go to Drive under `Litwalls Orders / #1012 / <product> - <size>`, along
  with the customer's untouched `original`. Local work files are deleted once
  they are uploaded.
- Once its job's sheets are made, Studio sets the order's
  `custom.print_files` metafield to the Drive folder and adds the tag
  `print-files-ready`; that tag is how Studio knows not to pick the order up
  again. An order already in New orders that gets the tag some other way (by hand,
  or from another computer) moves to **Earlier orders** at the next **Check new
  orders**. So do orders sent back by **Delete job**, since the tag stays on: to
  print those again, put them in a new job before the next check. Orders in a job
  are left to their job. Studio does not touch the order note, so the Drive-links
  Flow above is unaffected.
- **Retry** on a failed order picks up where it stopped: finished lines are
  skipped and files already in Drive are reused.
- **Retro Prints** and **Mini Pocket Prints** are made as bordered prints at true size,
  300 dpi: the photo is cut to the window inside the border (the same window the
  storefront's crop editor shows) and set on white paper. The prints go to the
  order's Drive folder (`print-01.png`, …) and wait in a pool under
  `workspace/print-pool/`. A line's quantity means that many copies of each print.
- The **free-gift pack** is made exactly like a paid set (its Drive folder is
  marked "(free gift)"). If the customer never added photos to it there is
  nothing to print: the line is noted and counted as done.
- Catalogue posters are downloaded from their Drive folder for the sheets.

### Sheets

Two papers, a PDF for each. A page is the whole paper, a sheet to a page, with the
printable area in the middle and 0.25 in of white all round. Print at 100% (actual
size), never "fit to page".

| Paper (page) | Printable area | Holds |
|---|---|---|
| 12 × 18 | 11.5 × 17.5 in | Retro and Mini Pocket prints: 18 mini, 12 retro 3.5 × 4.2 or 4 retro A6 |
| 13 × 19 | 12.5 × 18.5 in | Posters: 4 A5, 2 A4, 1 A3 or one 13 × 19 |

- Sizes on the same paper are mixed in rows, one size to a row (an A4 and two A5
  share a sheet). Studio always uses the fewest sheets; the preview says what a
  part-filled sheet still has room for.
- **White border.** A5, A4 and A3 artwork is printed complete at full size with a
  white border outside it (3, 4 and 6 mm), and the cut marks are outside the
  border. The sizes are in `src/lib/orders/pieces.ts`. Split-poster panels in A4
  and A3 have no border: their marks are at the edge of the artwork. A 13 × 19
  fills its file, so the paper's own 0.25 in edge is its border and it is not cut.
- **Joined lines.** The storefront sometimes puts several posters of one size on
  one order line (Razorpay would over-discount them otherwise) and notes each as
  `Print 1 copies`, `Print 1 Artwork`, `Print 2 Border` … Studio takes them apart
  again (`separateLines` in `extract.ts`). If the copies in the notes don't add up
  to the number ordered, the items fail with a reason instead of printing.
- **No border.** When a customer picks "No border" on a single poster (the line
  property `Border: No border`), its cut marks sit at the edge of the artwork, as for
  a split panel. A 13 × 19 has no room for marks: trim it by hand to the picture,
  12.5 × 18.5 in. The PDF's page list says so, and the Orders screen shows a badge.
- **Cut marks** are thin grey lines along every edge of a print, the same on both
  papers. Cut the rows apart first, then the pieces out of each row. Where rows
  touch, one cut does both and the line shows only at the sides and between prints.
- **Safe margin**, 12 × 18 only: nothing (print, cut mark or number) goes closer than
  0.2 in to the file's edge. Set `ORDERS_SHEET_MARGIN_IN` to change it.
- The order number (`#1012`) is printed outside the cut line; split panels add
  `1/3` to `3/3`. A 13 × 19 has no room for it, so it is in the PDF's page list.
- **Quality.** Sheets go into the PDF lossless (`src/lib/orders/pdf.ts`), at 300 dpi;
  a full 13 × 19 poster keeps its own pixels. Expect roughly 10 MB a page.
- **Colour.** The PDF is RGB with the sRGB profile embedded, not CMYK. The print
  provider's Xerox Versant 4100 has a Fiery print server, which converts to its own
  inks. Ask them to turn on "Use RGB embedded profile" there.
- The PDF's page list (bookmarks) names the orders on each page. New sheets are not
  uploaded to Drive; each order's own print files still are.
- Jobs are kept in `workspace/print-jobs/<number>/`.
- The paper size and borders of retro and mini prints mirror the storefront
  (`npm run check:drift`).
- **Trial runs.** `STUDIO_ORDERS_DRY_RUN=1` stops Studio writing to Shopify (no
  metafield, no tag). Drive uploads still happen.
- The Shopify token needs `read_orders` and `write_orders` (plus
  `read_all_orders` for anything older than 60 days).
- Privacy: only the order number, date and line items are requested from
  Shopify. Customer names, addresses and contact details are never fetched.
- **Find order number** searches new orders, jobs and earlier orders at once.
- Tests: `tests/orders-*.test.ts` cover the line parsing, crop notes, image
  framing, sheet layout, and a job from start to PDF with a stand-in for Drive.

## Notes

**Do not add `proxy.ts`.** With one present, Next buffers the whole request body
in memory (10MB default) and **silently truncates** anything larger — the
request does not fail. A 25MB poster posted to `/api/ingest` would arrive as a
corrupt 10MB file with only a console warning. There is no auth to enforce here,
so there is no reason to add one.

**Do not add `--hostname 0.0.0.0` to the dev script.** It is the only thing that
would make this reachable from the LAN, and there is no authentication behind it.
