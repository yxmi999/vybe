"use client";
// Direct-manipulation zoom editor drawn over the (un-zoomed) preview frame.
//
// The bright box is exactly what the viewer will see after the zoom; the dim
// area around it is cropped away. Drag the box to move it, drag a corner to
// zoom, scroll to zoom, or click anywhere outside the box to jump it there.
//
// Geometry (all fractions of the stage, 0..1). Zoom z shows a window of size
// w = 1/z on both axes; focus fx/fy places it: left = (1 - w) * fx. This is the
// same mapping the CSS transform-origin preview and the FFmpeg crop/zoompan
// use, so the box always matches the export.
import { useRef } from "react";
import { ZOOM_MAX } from "@/lib/clip-filters";

type Props = {
  z: number;              // 1..ZOOM_MAX
  x: number; y: number;   // focus, 0..100
  mirror: boolean;        // the picture is flipped; the overlay isn't
  recording?: boolean;
  onChange: (z: number, x: number, y: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const MIN_W = 1 / ZOOM_MAX;

// Box (left/top/size) → zoom + focus. Keeps the previous focus on an axis the
// box can't move along (full-size box).
function fromBox(left: number, top: number, w: number, prevX: number, prevY: number) {
  const free = 1 - w;
  return {
    z: clamp(1 / w, 1, ZOOM_MAX),
    x: free > 1e-3 ? clamp(left / free, 0, 1) * 100 : prevX,
    y: free > 1e-3 ? clamp(top / free, 0, 1) * 100 : prevY,
  };
}

export function ZoomBox({ z, x, y, mirror, recording, onChange, onDragStart, onDragEnd }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const drag = useRef<
    | { kind: "move"; offX: number; offY: number }
    | { kind: "resize" }
    | null
  >(null);

  const w = 1 / clamp(z, 1, ZOOM_MAX);
  const fx = x / 100, fy = y / 100;
  const left = (1 - w) * fx;
  const top = (1 - w) * fy;
  // Display-space left (the overlay sits outside the mirrored picture).
  const dLeft = mirror ? 1 - left - w : left;

  // Pointer → picture-space fraction (undo the mirror on x).
  function pt(e: { clientX: number; clientY: number }) {
    const r = rootRef.current!.getBoundingClientRect();
    const px = clamp((e.clientX - r.left) / r.width, 0, 1);
    return { px: mirror ? 1 - px : px, py: clamp((e.clientY - r.top) / r.height, 0, 1) };
  }

  function placeCenter(cx: number, cy: number, size: number) {
    const l = clamp(cx - size / 2, 0, 1 - size);
    const t = clamp(cy - size / 2, 0, 1 - size);
    const r = fromBox(l, t, size, x, y);
    onChange(r.z, r.x, r.y);
  }

  function begin(e: React.PointerEvent, kind: "move" | "resize") {
    e.stopPropagation(); e.preventDefault();
    rootRef.current?.setPointerCapture?.(e.pointerId);
    const { px, py } = pt(e);
    if (kind === "move") {
      const inside = px >= left && px <= left + w && py >= top && py <= top + w;
      if (inside) drag.current = { kind: "move", offX: px - (left + w / 2), offY: py - (top + w / 2) };
      else {
        // Click outside the box: jump it there (zooming in a little first if
        // the box is the full frame, so there's something to move).
        const size = w > 0.98 ? 1 / 1.5 : w;
        placeCenter(px, py, size);
        drag.current = { kind: "move", offX: 0, offY: 0 };
      }
    } else drag.current = { kind: "resize" };
    onDragStart?.();
  }

  function move(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    const { px, py } = pt(e);
    if (d.kind === "move") {
      placeCenter(px - d.offX, py - d.offY, w);
    } else {
      // Resize around the box center: size follows the pointer's distance.
      const cx = left + w / 2, cy = top + w / 2;
      const size = clamp(2 * Math.max(Math.abs(px - cx), Math.abs(py - cy)), MIN_W, 1);
      placeCenter(cx, cy, size);
    }
  }

  function end(e: React.PointerEvent) {
    if (!drag.current) return;
    drag.current = null;
    rootRef.current?.releasePointerCapture?.(e.pointerId);
    onDragEnd?.();
  }

  function wheel(e: React.WheelEvent) {
    e.stopPropagation();
    const nz = clamp(z * (e.deltaY < 0 ? 1.08 : 1 / 1.08), 1, ZOOM_MAX);
    placeCenter(left + w / 2, top + w / 2, 1 / nz);
  }

  function key(e: React.KeyboardEvent) {
    const step = e.shiftKey ? 0.1 : 0.02;
    const cx = left + w / 2, cy = top + w / 2;
    const sx = mirror ? -1 : 1;
    const act: Record<string, () => void> = {
      ArrowLeft:  () => placeCenter(cx - step * sx, cy, w),
      ArrowRight: () => placeCenter(cx + step * sx, cy, w),
      ArrowUp:    () => placeCenter(cx, cy - step, w),
      ArrowDown:  () => placeCenter(cx, cy + step, w),
      "+": () => placeCenter(cx, cy, 1 / clamp(z + 0.1, 1, ZOOM_MAX)),
      "=": () => placeCenter(cx, cy, 1 / clamp(z + 0.1, 1, ZOOM_MAX)),
      "-": () => placeCenter(cx, cy, 1 / clamp(z - 0.1, 1, ZOOM_MAX)),
    };
    if (act[e.key]) { e.preventDefault(); e.stopPropagation(); act[e.key](); }
  }

  const corner = "absolute w-3.5 h-3.5 bg-white border-2 border-violet-500 rounded-sm shadow-[0_1px_3px_rgba(0,0,0,0.5)] cursor-nwse-resize";
  const cornerNE = corner.replace("cursor-nwse-resize", "cursor-nesw-resize");

  return (
    <div
      ref={rootRef}
      role="application"
      aria-label="Zoom area. Drag the box to move, drag a corner or scroll to zoom, arrow keys to nudge, plus and minus to zoom."
      tabIndex={0}
      className="absolute inset-0 z-[25] touch-none select-none outline-none cursor-crosshair"
      onPointerDown={(e) => begin(e, "move")}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onWheel={wheel}
      onKeyDown={key}
    >
      <div
        className={`absolute cursor-move ${recording ? "ring-2 ring-red-500" : "ring-2 ring-white/90"}`}
        style={{
          left: `${dLeft * 100}%`, top: `${top * 100}%`, width: `${w * 100}%`, height: `${w * 100}%`,
          // Dim everything outside the box.
          boxShadow: "0 0 0 9999px rgba(0,0,0,0.55)",
        }}
      >
        {/* Rule-of-thirds guides */}
        <div className="absolute inset-0 pointer-events-none opacity-40"
          style={{
            backgroundImage:
              "linear-gradient(to right, transparent calc(33.33% - 0.5px), rgba(255,255,255,0.6) calc(33.33% - 0.5px), rgba(255,255,255,0.6) calc(33.33% + 0.5px), transparent calc(33.33% + 0.5px), transparent calc(66.66% - 0.5px), rgba(255,255,255,0.6) calc(66.66% - 0.5px), rgba(255,255,255,0.6) calc(66.66% + 0.5px), transparent calc(66.66% + 0.5px))," +
              "linear-gradient(to bottom, transparent calc(33.33% - 0.5px), rgba(255,255,255,0.6) calc(33.33% - 0.5px), rgba(255,255,255,0.6) calc(33.33% + 0.5px), transparent calc(33.33% + 0.5px), transparent calc(66.66% - 0.5px), rgba(255,255,255,0.6) calc(66.66% - 0.5px), rgba(255,255,255,0.6) calc(66.66% + 0.5px), transparent calc(66.66% + 0.5px))",
          }} />
        <span className={`absolute left-1.5 top-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold tabular-nums pointer-events-none ${recording ? "bg-red-600 text-white" : "bg-black/70 text-white"}`}>
          {recording ? "● REC " : ""}{z.toFixed(2)}×
        </span>
        {[
          { cls: `${corner} -left-[7px] -top-[7px]` },
          { cls: `${cornerNE} -right-[7px] -top-[7px]` },
          { cls: `${cornerNE} -left-[7px] -bottom-[7px]` },
          { cls: `${corner} -right-[7px] -bottom-[7px]` },
        ].map((c, i) => (
          <span key={i} className={c.cls} onPointerDown={(e) => begin(e, "resize")} />
        ))}
      </div>
      {z < 1.01 && !recording && (
        <div className="absolute left-1/2 bottom-3 -translate-x-1/2 px-2.5 py-1 rounded-full bg-black/75 text-white text-[11px] font-medium pointer-events-none whitespace-nowrap">
          Click where to zoom · drag a corner inward · or scroll
        </div>
      )}
    </div>
  );
}

// Drop keyframes that a straight line between their neighbours already
// reproduces (recorded moves sample ~8×/s; most samples are redundant).
export function thinKeys<K extends { time: number; z: number; x?: number; y?: number }>(keys: K[], tol = { z: 0.02, p: 1.2 }): K[] {
  if (keys.length <= 2) return keys;
  const out: K[] = [keys[0]];
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1], k = keys[i], b = keys[i + 1];
    const f = (k.time - a.time) / ((b.time - a.time) || 1);
    const lerp = (p: number, q: number) => p + (q - p) * f;
    const off =
      Math.abs(lerp(a.z, b.z) - k.z) > tol.z ||
      Math.abs(lerp(a.x ?? 50, b.x ?? 50) - (k.x ?? 50)) > tol.p ||
      Math.abs(lerp(a.y ?? 50, b.y ?? 50) - (k.y ?? 50)) > tol.p;
    if (off) out.push(k);
  }
  out.push(keys[keys.length - 1]);
  return out;
}
