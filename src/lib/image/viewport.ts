/**
 * Where a zoomable picture sits in its window. Pure, for `QualityViewer`.
 *
 * Zoom is counted in the screen's real pixels: at 1 every pixel of the image
 * is exactly one pixel of the screen. In CSS pixels it would be off on any
 * display scaled to 125% or 150%, and "100%" would look soft for a reason that
 * has nothing to do with the image.
 */

export type Size = { width: number; height: number };

/** The window, in CSS pixels, and how many screen pixels each of those is. */
export type Box = Size & { dpr: number };

/** `zoom` null follows the window: the whole picture, whatever its size. */
export type View = {
  zoom: number | null;
  /** The point of the image (0..1) in the middle of the window. */
  cx: number;
  cy: number;
};

export const FIT: View = { zoom: null, cx: 0.5, cy: 0.5 };
export const MAX_ZOOM = 4;

/** The zoom that shows the whole picture. Never enlarges a small one. */
export function fitZoom(image: Size, box: Box): number {
  return Math.min(1, (box.width * box.dpr) / image.width, (box.height * box.dpr) / image.height);
}

export function zoomOf(view: View, image: Size, box: Box): number {
  return view.zoom ?? fitZoom(image, box);
}

/** One axis: centred when it fits, otherwise never leaving a gap at an edge. */
function offset(centre: number, length: number, room: number): number {
  if (length <= room) return (room - length) / 2;
  return Math.min(0, Math.max(room - length, room / 2 - centre * length));
}

/** The picture's place in the window, in CSS pixels. */
export function place(view: View, image: Size, box: Box) {
  const scale = zoomOf(view, image, box) / box.dpr;
  const width = image.width * scale;
  const height = image.height * scale;
  // On whole screen pixels, or the browser resamples a 100% picture.
  const snap = (value: number) => Math.round(value * box.dpr) / box.dpr;
  return {
    width,
    height,
    left: snap(offset(view.cx, width, box.width)),
    top: snap(offset(view.cy, height, box.height)),
  };
}

/** Zoom to `zoom`, keeping what is under `at` (CSS pixels in the window) there. */
export function zoomTo(
  view: View,
  image: Size,
  box: Box,
  zoom: number,
  at: { x: number; y: number } = { x: box.width / 2, y: box.height / 2 },
): View {
  const fit = fitZoom(image, box);
  if (zoom <= fit) return FIT;

  const next = Math.min(MAX_ZOOM, zoom);
  const now = place(view, image, box);
  const scale = next / box.dpr;
  const centre = (point: number, start: number, length: number, room: number, full: number) => {
    const under = Math.min(1, Math.max(0, (point - start) / length));
    return under + (room / 2 - point) / (full * scale);
  };
  return settle(
    {
      zoom: next,
      cx: centre(at.x, now.left, now.width, box.width, image.width),
      cy: centre(at.y, now.top, now.height, box.height, image.height),
    },
    image,
    box,
  );
}

/** Move the picture by a distance in CSS pixels. */
export function panBy(view: View, image: Size, box: Box, dx: number, dy: number): View {
  if (view.zoom === null) return view;
  const { width, height } = place(view, image, box);
  return settle({ ...view, cx: view.cx - dx / width, cy: view.cy - dy / height }, image, box);
}

/** Keep the centre to where the picture can go, so a drag past an edge is not owed back. */
function settle(view: View, image: Size, box: Box): View {
  const scale = zoomOf(view, image, box) / box.dpr;
  const axis = (centre: number, length: number, room: number) => {
    const half = room / 2 / length;
    return half >= 0.5 ? 0.5 : Math.min(1 - half, Math.max(half, centre));
  };
  return {
    zoom: view.zoom,
    cx: axis(view.cx, image.width * scale, box.width),
    cy: axis(view.cy, image.height * scale, box.height),
  };
}
