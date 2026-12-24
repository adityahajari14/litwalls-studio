/**
 * One-time server setup, run by Next before any route handler.
 */
export async function register() {
  // Only the Node runtime has sharp; the edge runtime would fail the import.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const sharp = (await import("sharp")).default;

  /**
   * Disable sharp's operation cache.
   *
   * It keeps decoded images — and their file handles — alive between calls,
   * keyed by path. On Windows that makes a file it has read unwritable until
   * the handle is released, so re-rendering a poster failed with "unable to
   * open for write / Invalid argument" on a file the process itself was
   * holding. The cache only helps when the same input is processed repeatedly,
   * which is the opposite of this pipeline: every poster is read once.
   */
  sharp.cache(false);

  /**
   * Cap libvips' thread pool.
   *
   * sharp defaults to one thread per core and the pipeline already runs two
   * jobs concurrently, so an eight-core machine ends up with sixteen encode
   * threads fighting each other — and a laptop that stops responding while a
   * batch renders. This runs next to the user's browser; leaving headroom
   * matters more than finishing a second sooner.
   */
  sharp.concurrency(2);

  // Two seconds: after Next's first look at the folders, before anyone clicks.
  if (process.env.NODE_ENV === "development") {
    setTimeout(() => {
      import("@/lib/dev-routes")
        .then((dev) => dev.relistRoutes())
        .catch((cause) => console.warn("[dev] could not refresh the route list:", cause));
    }, 2000);
  }

  /**
   * Carry on filing to Drive whatever was cut off by the last shutdown.
   *
   * Deferred and not awaited: register() must finish before the server takes
   * requests, and walking every batch is not worth delaying startup for. A
   * failure here is harmless — the Drive status poll retries the resume.
   */
  setTimeout(() => {
    import("@/lib/drive/queue")
      .then((queue) => queue.resumeDrive())
      .catch((cause) => console.error("[drive] resume on start failed:", cause));
  }, 3000);
}
