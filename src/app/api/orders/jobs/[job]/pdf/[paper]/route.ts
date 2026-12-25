import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { printJobFiles, readPrintJob } from "@/lib/orders/job-store";

/** A job's sheets on one paper size, as the PDF for the print provider. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/orders/jobs/[job]/pdf/[paper]">,
) {
  const { job, paper } = await ctx.params;
  const record = /^[1-9]\d{0,8}$/.test(job) ? await readPrintJob(Number(job)) : null;
  if (!record || record.cancelled) return new Response("That job no longer exists.", { status: 404 });
  if (!record.sheetsAt) return new Response("This job's sheets are not made yet.", { status: 409 });

  // The name comes from the job's record, never from the address.
  const pdf = record.pdfs?.find((entry) => entry.paper === paper);
  if (!pdf) return new Response("This job has no PDF for that paper.", { status: 404 });

  const path = join(printJobFiles(record.number), pdf.file);
  const size = await stat(path).then(
    (stats) => stats.size,
    () => null,
  );
  if (size === null) return new Response("This PDF is no longer on this computer.", { status: 404 });

  return new Response(Readable.toWeb(createReadStream(path)) as unknown as ReadableStream, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(size),
      "Content-Disposition": `attachment; filename="${pdf.file}"`,
      "Cache-Control": "no-store",
    },
  });
}
