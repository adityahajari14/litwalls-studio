import { jobName, printJobFiles, readPrintJob } from "@/lib/orders/job-store";
import { collectFiles, zipStream } from "@/lib/pipeline/archive";

/**
 * A job's sheets as a ZIP for the print provider: a folder per paper size and a
 * note saying how to print them. Streamed one file at a time.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/orders/jobs/[job]/zip">) {
  const { job } = await ctx.params;
  const record = /^[1-9]\d{0,8}$/.test(job) ? await readPrintJob(Number(job)) : null;
  if (!record || record.cancelled) return new Response("That job no longer exists.", { status: 404 });
  if (!record.sheetsAt) return new Response("This job's sheets are not made yet.", { status: 409 });

  const name = `Litwalls job ${jobName(record.number)}`;
  const entries = await collectFiles(printJobFiles(record.number), name);
  if (entries.length === 0) {
    return new Response("This job's sheet files are no longer on this computer.", { status: 404 });
  }

  return new Response(zipStream(entries), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}.zip"`,
      "Cache-Control": "no-store",
    },
  });
}
