import { useEffect, useRef, useState } from "preact/hooks";
import { cancelPick, justSet, loopKm, mode, movePoint, points, removePoint, target } from "../state.ts";
import { canCancel, rowsOf, type Target } from "../stops.ts";
import { Check, Close, Grip, Search } from "./Icons.tsx";
import "./stops.css";

const slot = (at: number, n: number) => (at === 0 ? "start" : at === n - 1 ? "destination" : "stop");

/** What the active row is for, in the words the rider sees. */
export function targetWords(t: Target, pts: readonly unknown[]): { title: string; hint: string } {
  if (t.kind === "extend") return { title: "Extend route", hint: "Tap the map to extend the route" };
  if (t.kind === "insert") return { title: "New stop", hint: "Tap the map to add a stop" };
  const what = slot(t.at, pts.length);
  return pts[t.at]
    ? { title: `Change ${what}`, hint: `Tap the map to move the ${what}` }
    : { title: `Choose a ${what}`, hint: `Tap the map to set the ${what}` };
}

/** Where row `i` should sit while row `from` is being dragged to `to`. */
function shiftFor(i: number, from: number, to: number, rowH: number): number {
  if (i === from) return 0;
  if (from < to && i > from && i <= to) return -rowH;
  if (from > to && i >= to && i < from) return rowH;
  return 0;
}

/** Start, stops and end, plus the new stop being added. The active row looks and works like a search field. */
export function StopList({ onSearch }: { onSearch: (at: number | null) => void }) {
  const pts = points.value;
  const t = target.value;
  const isLoop = mode.value === "loop";
  const rows = rowsOf(isLoop ? pts.slice(0, 1) : pts, t);
  const activeRow = rows.findIndex((r) => r.active);
  const set = justSet.value;
  const list = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ from: number; dy: number; rowH: number } | null>(null);
  const to = drag ? Math.max(0, Math.min(rows.length - 1, drag.from + Math.round(drag.dy / drag.rowH))) : -1;

  // Keep the row that matters in view, with a neighbour on each side, however long the list is.
  const focusRow = activeRow >= 0 ? activeRow : set?.at ?? -1;
  useEffect(() => {
    const el = list.current;
    const row = el?.children[focusRow] as HTMLElement | undefined;
    if (!el || !row) return;
    el.scrollTop = row.offsetTop - (el.clientHeight - row.offsetHeight) / 2;
  }, [focusRow, rows.length, t?.kind]);

  // Fade the edge of a long list where there are more rows to scroll to.
  const markEdges = () => {
    const el = list.current;
    if (!el) return;
    el.classList.toggle("more-above", el.scrollTop > 4);
    el.classList.toggle("more-below", el.scrollTop < el.scrollHeight - el.clientHeight - 4);
  };
  useEffect(markEdges);

  const onDown = (i: number) => (e: PointerEvent) => {
    // Keep our own handle on the element: e.currentTarget is cleared once this handler returns.
    const el = e.currentTarget as HTMLElement;
    const row = el.closest(".point-row") as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const rowH = row.offsetHeight + 2;
    setDrag({ from: i, dy: 0, rowH });
    const move = (ev: PointerEvent) => setDrag({ from: i, dy: ev.clientY - startY, rowH });
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      const end = Math.max(0, Math.min(rows.length - 1, i + Math.round((ev.clientY - startY) / rowH)));
      setDrag(null);
      if (end !== i && ev.type !== "pointercancel") movePoint(i, end);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return (
    <div class="point-rows" ref={list} onScroll={markEdges} role="group" aria-label={isLoop ? "Loop start" : "Stops"}>
      {rows.map(({ point, at, active }, i) => {
        // Kinds follow the slot, so a stop dragged to the top becomes the start.
        const what = at === null ? "stop" : slot(at, pts.length);
        const kind = what === "start" ? "start" : what === "destination" ? "end" : "via";
        const name = point?.label ?? (at === null ? "New stop" : `Choose a ${what}`);
        const confirmed = !active && set !== null && set.at === at;
        const style = drag
          ? { transform: `translateY(${i === drag.from ? drag.dy : shiftFor(i, drag.from, to, drag.rowH)}px)`, transition: i === drag.from ? "none" : "transform 120ms ease" }
          : undefined;
        // On the active row the cross backs out of the change; elsewhere it removes the place.
        const backsOut = active && canCancel(pts, t);
        const removable = backsOut || rows.length > 2 || !!point;
        return (
          <div key={at === null ? "new" : `p${at}`} style={style}
            class={`point-row${active ? " active" : ""}${confirmed ? " confirmed" : ""}${drag?.from === i ? " dragging" : ""}`}>
            <span class="row-mark" aria-hidden="true">
              {active ? <Search size={18} /> : confirmed ? <Check size={18} /> : <span class={`dot dot-${kind}`} />}
            </span>
            <button class={point ? "point-label" : "point-label empty"} data-active-row={active ? "" : undefined}
              aria-label={active ? `${point ? `Change ${name}` : name}: search, or tap the map` : point ? `${name}, ${what}. Change` : name}
              aria-current={active ? "true" : undefined} onClick={() => onSearch(at)}>
              {active && !point ? "Search or tap the map" : name}
            </button>
            {removable && (
              <button class="mini-btn" aria-label={backsOut ? (at === null ? "Cancel new stop" : "Keep it as it is") : `${rows.length > 2 ? "Remove" : "Clear"} ${name}`}
                onClick={() => (backsOut ? cancelPick() : removePoint(at!))}><Close size={16} /></button>
            )}
            {!isLoop && !active && rows.length > 1 && (
              <button class="mini-btn grip" aria-label={`Move ${name}: drag, or use the arrow keys`}
                onPointerDown={onDown(i)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" && i > 0) { e.preventDefault(); movePoint(i, i - 1); }
                  if (e.key === "ArrowDown" && i < rows.length - 1) { e.preventDefault(); movePoint(i, i + 1); }
                }}>
                <Grip />
              </button>
            )}
          </div>
        );
      })}
      {isLoop && (
        <label class="loop-slider">
          <span>Distance <strong>{loopKm.value} km</strong></span>
          <input type="range" min={4} max={60} step={1} value={loopKm.value}
            onChange={(e) => (loopKm.value = Number((e.target as HTMLInputElement).value))} />
        </label>
      )}
    </div>
  );
}

/** Folded stop list: start → end, and how many stops between. */
export function StopsSummary({ onOpen }: { onOpen: () => void }) {
  const pts = points.value;
  const stops = pts.length - 2;
  return (
    <button class="stops-summary" onClick={onOpen} aria-label={`${pts[0]?.label ?? "Start"} to ${pts[pts.length - 1]?.label ?? "destination"}, ${stops} stop${stops === 1 ? "" : "s"}. Show all stops`}>
      <span class="summary-line"><span class="ellipsis">{pts[0]?.label ?? "Start"}</span><span aria-hidden="true">→</span><span class="ellipsis">{pts[pts.length - 1]?.label ?? "Destination"}</span></span>
      <span class="summary-stops">{stops} stop{stops === 1 ? "" : "s"}</span>
    </button>
  );
}
