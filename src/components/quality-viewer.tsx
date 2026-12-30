"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui";
import {
  FIT,
  panBy,
  place,
  zoomOf,
  zoomTo,
  type Box,
  type Size,
  type View,
} from "@/lib/image/viewport";

const STEP = 1.4;
/** How far an arrow key moves the picture, in CSS pixels. */
const NUDGE = 80;

/**
 * Look closely at the finished artwork: zoom, drag, full screen.
 *
 * Shows the lossless file every print is cut from, at up to 4x its own pixels.
 */
export function QualityViewer({
  src,
  alt,
  onCover,
}: {
  src: string;
  alt: string;
  /** Told when the viewer starts (from the press on) or stops covering the page. */
  onCover?: (covering: boolean) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);

  const [image, setImage] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const [box, setBox] = useState<Box | null>(null);
  const [view, setView] = useState<View>(FIT);
  const [dragging, setDragging] = useState(false);
  /** "window" fills the browser's window, for when it refuses the whole screen. */
  const [cover, setCover] = useState<"screen" | "window" | null>(null);
  const full = cover !== null;

  const loaded = useCallback((element: HTMLImageElement | null) => {
    // Also the ref: a cached picture can finish before React is listening.
    if (!element?.complete) return;
    setFailed(element.naturalWidth === 0);
    if (element.naturalWidth > 0) {
      setImage({ width: element.naturalWidth, height: element.naturalHeight });
    }
  }, []);

  useEffect(() => {
    const element = windowRef.current;
    if (!element) return;
    const measure = () =>
      setBox({
        width: element.clientWidth,
        height: element.clientHeight,
        dpr: window.devicePixelRatio || 1,
      });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    // The browser's own zoom changes the pixel ratio.
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  useEffect(() => {
    const onChange = () => {
      const on = frameRef.current !== null && document.fullscreenElement === frameRef.current;
      setCover(on ? "screen" : null);
      if (on) windowRef.current?.focus();
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    const frame = frameRef.current;
    if (cover !== "window" || !frame) return;
    // A popover sits above everything, the page's own header and buttons included.
    frame.popover = "manual";
    frame.showPopover();
    windowRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCover(null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      frame.popover = null;
    };
  }, [cover]);

  const tellCover = useEffectEvent((covering: boolean) => onCover?.(covering));
  useEffect(() => {
    if (!full) return;
    tellCover(true);
    return () => tellCover(false);
  }, [full]);

  const change = (next: (view: View, image: Size, box: Box) => View) => {
    if (image && box) setView((now) => next(now, image, box));
  };
  const zoomBy = (factor: number, at?: { x: number; y: number }) =>
    change((v, i, b) => zoomTo(v, i, b, zoomOf(v, i, b) * factor, at));
  const actualSize = (at?: { x: number; y: number }) => change((v, i, b) => zoomTo(v, i, b, 1, at));

  const onWheel = useEffectEvent((event: WheelEvent) => {
    // In the page a plain wheel still scrolls the page. A pinch arrives as Ctrl + wheel.
    if (!full && !event.ctrlKey) return;
    event.preventDefault();
    const bounds = windowRef.current!.getBoundingClientRect();
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 33 : 1;
    const delta = Math.max(-100, Math.min(100, event.deltaY * lines));
    // A pinch comes in much smaller steps than a wheel.
    const speed = event.ctrlKey && Math.abs(delta) < 50 ? 0.01 : 0.003;
    zoomBy(Math.exp(-delta * speed), {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
  });
  useEffect(() => {
    const element = windowRef.current;
    if (!element) return;
    // React's own wheel listener is passive and could not stop the page zooming.
    const listener = (event: WheelEvent) => onWheel(event);
    element.addEventListener("wheel", listener, { passive: false });
    return () => element.removeEventListener("wheel", listener);
  }, []);

  async function toggleFull() {
    if (cover === "screen") await document.exitFullscreen();
    else if (cover === "window") setCover(null);
    else {
      // Said now, not after a render: drawing the picture this large can take
      // long enough for a key press to get in first.
      onCover?.(true);
      try {
        await frameRef.current!.requestFullscreen();
      } catch {
        setCover("window");
      }
    }
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const pan = (dx: number, dy: number) => change((v, i, b) => panBy(v, i, b, dx, dy));

    if (event.key === "+" || event.key === "=") zoomBy(STEP);
    else if (event.key === "-") zoomBy(1 / STEP);
    else if (event.key === "0") setView(FIT);
    else if (event.key === "1") actualSize();
    else if (view.zoom === null) return;
    else if (event.key === "ArrowLeft") pan(NUDGE, 0);
    else if (event.key === "ArrowRight") pan(-NUDGE, 0);
    else if (event.key === "ArrowUp") pan(0, NUDGE);
    else if (event.key === "ArrowDown") pan(0, -NUDGE);
    else return;
    // Tells the page's own shortcuts that this key is taken.
    event.preventDefault();
  }

  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const ready = image !== null && box !== null && !failed;
  const zoom = ready ? zoomOf(view, image, box) : null;
  const zoomed = view.zoom !== null;

  return (
    <div
      ref={frameRef}
      onKeyDown={onKeyDown}
      className={`flex flex-col overflow-hidden bg-paper-50 ${
        full
          ? "fixed inset-0 m-0 h-full max-h-none w-full max-w-none border-0 p-0 text-ink-700"
          : "h-[min(70vh,640px)] rounded-lg border border-paper-300"
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-paper-300 bg-paper-100 px-2 py-1.5">
        <Button size="sm" onClick={() => zoomBy(1 / STEP)} disabled={!ready || !zoomed} aria-label="Zoom out">
          −
        </Button>
        <span className="tnum w-12 text-center text-xs text-ink-600">
          {zoom === null ? "—" : `${Math.round(zoom * 100)}%`}
        </span>
        <Button size="sm" onClick={() => zoomBy(STEP)} disabled={!ready} aria-label="Zoom in">
          +
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setView(FIT)} disabled={!ready} aria-pressed={!zoomed}>
          Fit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => actualSize()}
          disabled={!ready}
          title="One pixel of the image to one pixel of your screen"
        >
          100%
        </Button>
        <span className="tnum ml-auto text-xs text-ink-400">
          {ready ? `${image.width} × ${image.height} px` : ""}
        </span>
        <Button size="sm" onClick={toggleFull}>
          {full ? "Exit full screen" : "Full screen"}
        </Button>
      </div>

      <div
        ref={windowRef}
        tabIndex={0}
        role="group"
        aria-label="Artwork, zoom with + and −, move with the arrow keys"
        onDoubleClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          if (zoomed) setView(FIT);
          else actualSize({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
        }}
        onPointerDown={(event) => {
          if (!zoomed || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY };
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const from = drag.current;
          if (!from) return;
          const dx = event.clientX - from.x;
          const dy = event.clientY - from.y;
          drag.current = { x: event.clientX, y: event.clientY };
          change((v, i, b) => panBy(v, i, b, dx, dy));
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`relative min-h-0 flex-1 select-none overflow-hidden ${
          !zoomed ? "cursor-zoom-in" : dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
        style={{ touchAction: zoomed ? "none" : "auto" }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={loaded}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={(event) => loaded(event.currentTarget)}
          onError={() => setFailed(true)}
          className="pointer-events-none absolute max-w-none"
          style={
            ready
              ? {
                  ...place(view, image, box),
                  // Past 200% show the pixels themselves, not a blur of them.
                  imageRendering: zoom !== null && zoom >= 2 ? "pixelated" : "auto",
                }
              : { visibility: "hidden" }
          }
        />
        {ready ? null : (
          <p className="absolute inset-0 grid place-items-center px-6 text-center text-sm text-ink-500">
            {failed ? "The image could not be loaded. Run the batch again to make it." : "Loading the full-size image…"}
          </p>
        )}
      </div>
    </div>
  );
}
