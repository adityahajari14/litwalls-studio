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

The **Orders** page turns what customers bought into print-ready files in Drive.
Nothing runs on its own: press **Check new orders** and Studio reads the last 45
days of Shopify orders that are not yet marked, then works through them one at a
time (the upscaler is the slow part, about a minute a photo).

- **Custom Poster** and **Custom Split Poster** lines are handled. Studio makes
  the size the customer bought and no other: `A4.png` for a poster, `A4-p1.png`
  to `A4-p3.png` for a split. The crop the customer chose is applied first, the
  photo is trimmed to the print's exact shape, and it is upscaled only if it
  needs it (same rules as the catalogue).
- Files go to Drive under `Litwalls Orders / #1012 / <product> - <size>`, along
  with the customer's untouched `original`. Local work files are deleted once
  they are uploaded.
- When every line of an order is done, Studio sets the order's
  `custom.print_files` metafield to the Drive folder and adds the tag
  `print-files-ready`; that tag is how Studio knows not to pick the order up
  again. It does not touch the order note, so the Drive-links Flow above is
  unaffected.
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
- Order tags are set only when every print of an order is on a sheet.

### Sheets

Press **Make sheets** (the Sheets card on the Orders page) to put the waiting
prints on 11.5 × 17.5 in sheets. Studio never makes a sheet by itself, and a
partly filled sheet is made whenever you press the button.

- One print type per sheet: 18 mini (turned sideways, which fits two more than
  upright), 12 retro 3.5 × 4.2, or 4 retro A6.
- **Safe margin.** Nothing (print, cut mark or number) goes closer than 0.2 in
  to the paper's edge, since a printer cannot print right to it. Set
  `ORDERS_SHEET_MARGIN_IN` to change it. At 0 the paper holds 21 mini and 6 A6;
  A6 needs 17.48 of the paper's 17.5 in for three rows, so any margin costs it
  a row.
- Prints from one order are kept together where they fit. If keeping them whole
  would cost an extra sheet, an order is split across two, so the sheet count is
  always the minimum.
- Cut marks run along every print edge into the gutters and margins. Mini and A6
  sheets use the full 17.5 in, so their rows touch: the cut is marked in the
  gutters between columns and the side margins, never on a print.
- The order number (`#1012`) is printed against the left edge of each print,
  reading upward, outside the print.
- Each sheet is a 300 dpi JPEG, uploaded with a packing list (`.txt`: which orders
  are in each row) to `Litwalls Orders / Sheets / <print type>`. The packing list
  holds order numbers only.
- The paper size and borders mirror the storefront (`npm run check:drift`).
- **Trial runs.** `STUDIO_ORDERS_DRY_RUN=1` stops Studio writing to Shopify (no
  metafield, no tag) and keeps each sheet's JPEG and packing list in
  `workspace/sheets/`, so made-up orders can be run through safely.
- The Shopify token needs `read_orders` and `write_orders` (plus
  `read_all_orders` for anything older than 60 days).
- Privacy: only the order number, date and line items are requested from
  Shopify. Customer names, addresses and contact details are never fetched.
- The page filters orders by **Needs attention / In progress / Waiting for a sheet /
  Done** (each with a count) and lists the newest 25 until you press Show all.
  Each order links to its Drive folder and its Shopify admin page; each line to
  its own folder and, for photo sets, the numbers of the sheets its prints went on.
  A failed order (or one stopped by Drive being disconnected) has a Retry /
  Try again button that carries on where it stopped.
- Tests: `tests/orders-*.test.ts` cover the line parsing, crop notes, and the
  image framing with synthetic photos.

## Notes

**Do not add `proxy.ts`.** With one present, Next buffers the whole request body
in memory (10MB default) and **silently truncates** anything larger — the
request does not fail. A 25MB poster posted to `/api/ingest` would arrive as a
corrupt 10MB file with only a console warning. There is no auth to enforce here,
so there is no reason to add one.

**Do not add `--hostname 0.0.0.0` to the dev script.** It is the only thing that
would make this reachable from the LAN, and there is no authentication behind it.
