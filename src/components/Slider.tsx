import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { onLiveFrame } from "../lib/live";

interface SliderProps {
  value?: number;
  max: number;
  step?: number;
  /** Reads a live value as playback moves (used by the seek bars; see lib/live.ts) instead of `value`. */
  poll?: () => number;
  onInput?: (v: number) => void;
  onCommit?: (v: number) => void;
  label: string;
  format?: (v: number) => string;
  disabled?: boolean;
  className?: string;
  showTooltip?: boolean;
  /**
   * For a slider in a scrolling page (the phone player's volume): a touch only moves it once the finger goes
   * sideways, or as a tap, so a swipe up or down that merely starts on it doesn't jump the value (to full volume,
   * say). The page still doesn't scroll from it: letting the browser pan vertically (touch-action: pan-y) made it
   * take slightly diagonal drags for scrolls and cancel them part-way.
   */
  ignoreVerticalSwipes?: boolean;
}

/** How far a finger moves before the slider decides whether it's sliding (`ignoreVerticalSwipes`). */
const DECIDE_PX = 6;

export function Slider({ value, max, step, poll, onInput, onCommit, label, format = (v) => String(Math.round(v)), disabled, className, showTooltip, ignoreVerticalSwipes }: SliderProps) {
  const root = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const drag = useRef<number | null>(null);
  /** A touch (with `ignoreVerticalSwipes`) that hasn't yet shown whether it slides. */
  const undecided = useRef<{ x: number; y: number } | null>(null);
  const lastText = useRef("");
  const [dragging, setDragging] = useState(false);
  const safeMax = max > 0 ? max : 1;

  const paint = (v: number) => {
    const el = root.current;
    if (!el) return;
    const p = Math.max(0, Math.min(1, v / safeMax));
    el.style.setProperty("--p", p.toFixed(4));
    const text = format(v);
    if (text !== lastText.current) {
      lastText.current = text;
      el.setAttribute("aria-valuenow", String(Math.round(v * 100) / 100));
      el.setAttribute("aria-valuetext", text);
    }
  };

  useLayoutEffect(() => {
    if (drag.current === null && value !== undefined) paint(value);
  });

  useEffect(() => {
    if (!poll) return;
    return onLiveFrame(() => {
      if (drag.current === null) paint(poll());
    });
    // paint closes over max/format; restart when they change.
  }, [poll, safeMax, format]);

  const valueAt = (clientX: number) => {
    const rect = root.current!.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const raw = p * safeMax;
    return step ? Math.round(raw / step) * step : raw;
  };

  const grab = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const v = valueAt(e.clientX);
    drag.current = v;
    setDragging(true);
    paint(v);
    onInput?.(v);
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    undecided.current = null;
    if (disabled || e.button !== 0) return;
    if (ignoreVerticalSwipes && e.pointerType === "touch") {
      // Captured now, not once it slides: moving a touch's capture later (from the part it landed on) fires a
      // lostpointercapture that bubbles here and ended the slide as it began.
      e.currentTarget.setPointerCapture(e.pointerId);
      undecided.current = { x: e.clientX, y: e.clientY };
      return;
    }
    grab(e);
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const start = undecided.current;
    if (start) {
      const dx = Math.abs(e.clientX - start.x);
      const dy = Math.abs(e.clientY - start.y);
      if (dx < DECIDE_PX && dy < DECIDE_PX) return;
      undecided.current = null;
      // Sideways slides; a swipe up or down is ignored to its end.
      if (dx > dy) grab(e);
      return;
    }
    if (showTooltip && tip.current && root.current) {
      const v = valueAt(e.clientX);
      const rect = root.current.getBoundingClientRect();
      tip.current.textContent = format(v);
      tip.current.style.left = `${Math.max(0, Math.min(rect.width, e.clientX - rect.left))}px`;
    }
    if (drag.current === null) return;
    const v = valueAt(e.clientX);
    drag.current = v;
    paint(v);
    onInput?.(v);
  };

  const up = (e: PointerEvent<HTMLDivElement>) => {
    const start = undecided.current;
    if (start) {
      undecided.current = null;
      // A tap sets the value where it landed; a cancelled touch changes nothing.
      if (e.type !== "pointerup") return;
      const v = valueAt(start.x);
      paint(v);
      onInput?.(v);
      onCommit?.(v);
      return;
    }
    if (drag.current === null) return;
    const v = drag.current;
    drag.current = null;
    setDragging(false);
    onCommit?.(v);
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const current = poll ? poll() : value ?? 0;
    const inc = step ?? safeMax / 20;
    let v: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") v = current + inc;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") v = current - inc;
    else if (e.key === "PageUp") v = current + safeMax / 10;
    else if (e.key === "PageDown") v = current - safeMax / 10;
    else if (e.key === "Home") v = 0;
    else if (e.key === "End") v = safeMax;
    if (v === null) return;
    e.preventDefault();
    e.stopPropagation();
    v = Math.max(0, Math.min(safeMax, v));
    paint(v);
    onInput?.(v);
    onCommit?.(v);
  };

  return (
    <div
      ref={root}
      className={`slider${dragging ? " dragging" : ""}${disabled ? " disabled" : ""}${className ? ` ${className}` : ""}`}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(safeMax * 100) / 100}
      aria-disabled={disabled || undefined}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onKeyDown={key}
    >
      <div className="slider-track">
        <div className="slider-fill" />
      </div>
      {/* The rail is as wide as the slider and slides the thumb along by transform, so following playback never re-lays out the page. */}
      <div className="slider-rail"><div className="slider-thumb" /></div>
      {showTooltip ? <span ref={tip} className="slider-tip" aria-hidden="true" /> : null}
    </div>
  );
}
