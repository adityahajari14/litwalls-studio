import { readPrintJob } from "@/lib/orders/job-store";
import { sheetPreview } from "@/lib/orders/sheets";

/** A small picture of one of a job's sheets, before or after they are made. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/orders/jobs/[job]/preview/[index]">,
) {
  const { job, index } = await ctx.params;
  if (!/^[1-9]\d{0,8}$/.test(job) || !/^\d{1,4}$/.test(index)) {
    return new Response("Not a sheet.", { status: 400 });
  }

  const record = await readPrintJob(Number(job));
  if (!record || record.cancelled) return new Response("No such job.", { status: 404 });

  try {
    const image = await sheetPreview(record, Number(index));
    if (!image) return new Response("No such sheet.", { status: 404 });
    return new Response(new Uint8Array(image), {
      // The page asks with a version that changes when the picture does.
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
    });
  } catch (cause) {
    console.error(`[orders] preview of job ${job} sheet ${index} failed`, cause);
    return new Response("The preview could not be drawn.", { status: 500 });
  }
}
