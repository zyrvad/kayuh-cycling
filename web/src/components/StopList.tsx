import { useEffect, useRef, useState } from "preact/hooks";
import { lineLength } from "@kayuh/router";
import { shortName } from "../connectors.ts";
import { editSection } from "../picker.ts";
import { added, cancelPick, current, justSet, loopKm, mode, movePoint, pick, points, removePoint, removeSection, routeSections, sections, shortfall, target } from "../state.ts";
import { canCancel, rowsOf, stepRow, type Target } from "../stops.ts";
import { km } from "../util.ts";
import { Check, Close, Connector, Grip, Search } from "./Icons.tsx";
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

/** "Only 1.9 of 3.2 km can be ridden", with the name in it where the row doesn't already say. */
export const shortWords = (x: { followedM: number; lengthM: number }, of = "") => `Only ${(x.followedM / 1000).toFixed(1)} of ${(x.lengthM / 1000).toFixed(1)} km${of} can be ridden`;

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
  const rows = rowsOf(isLoop ? pts.slice(0, 1) : pts, t, routeSections.value);
  const activeRow = rows.findIndex((r) => r.active);
  const set = justSet.value;
  const list = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ from: number; dy: number; rowH: number } | null>(null);
  const to = drag ? Math.max(0, Math.min(rows.length - 1, drag.from + Math.round(drag.dy / drag.rowH))) : -1;

  // Keep the row that matters in view, with a neighbour on each side, however long the list is.
  const news = added.value;
  const newsRow = news ? rows.findIndex((r) => r.section?.key === news.key) : -1;
  const focusRow = activeRow >= 0 ? activeRow : set ? rows.findIndex((r) => r.at === set.at) : newsRow;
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

  /** One press of an arrow key. The grip that was pressed moves with its row, so keep the keyboard on it. */
  const [moved, setMoved] = useState("");
  const nudge = (i: number, dir: 1 | -1) => {
    const goal = stepRow(points.value, pick.value, i, dir, sections.value);
    if (goal === null) return;
    const row = movePoint(i, goal);
    setMoved(`Moved to ${row + 1} of ${rows.length}`);
    requestAnimationFrame(() => list.current?.children[row]?.querySelector<HTMLElement>(".grip")?.focus());
  };
  const grip = (i: number, name: string) => (
    <button class="mini-btn grip" aria-label={`Move ${name}: drag, or use the arrow keys`}
      onPointerDown={onDown(i)}
      onKeyDown={(e) => {
        const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
        if (dir) { e.preventDefault(); nudge(i, dir); }
      }}>
      <Grip />
    </button>
  );
  let nth = 0;

  return (
    <div class="point-rows" ref={list} onScroll={markEdges} role="group" aria-label={isLoop ? "Loop start" : "Stops"}>
      {rows.map(({ point, at, active, section }, i) => {
        // Kinds follow the slot, so a stop dragged to the top becomes the start.
        const what = at === null ? "stop" : slot(at, pts.length);
        const kind = what === "start" ? "start" : what === "destination" ? "end" : "via";
        const name = point?.label ?? (at === null ? "New stop" : `Choose a ${what}`);
        const confirmed = !active && set !== null && set.at === at;
        const style = drag
          ? { transform: `translateY(${i === drag.from ? drag.dy : shiftFor(i, drag.from, to, drag.rowH)}px)`, transition: i === drag.from ? "none" : "transform 120ms ease" }
          : undefined;
        if (section) {
          const short = shortfall(current.value, nth++), name = `Along ${shortName(section.name)}`, length = `${km(lineLength(section.line))} km`;
          return (
            <div key={`s${section.key}`} style={style} class={`point-row section${i === newsRow ? " confirmed" : ""}${drag?.from === i ? " dragging" : ""}`}>
              <span class="row-mark" aria-hidden="true"><Connector size={20} /></span>
              <button class="point-label" aria-label={`${name}, ${length}${short ? `. ${shortWords(short)}` : ""}. Change the section`} onClick={() => editSection(section.key)}>
                <span class="section-name">{name}</span>
                <span class={`section-m${short ? " short" : ""}`}>{short ? `${(short.followedM / 1000).toFixed(1)} of ${(short.lengthM / 1000).toFixed(1)} km rideable` : length}</span>
              </button>
              <button class="mini-btn" aria-label={`Remove ${name}`} onClick={() => removeSection(section.key)}><Close size={16} /></button>
              {grip(i, name)}
            </div>
          );
        }
        // On the active row the cross backs out of the change; elsewhere it removes the place.
        const backsOut = active && canCancel(pts, t);
        const removable = backsOut || pts.length > 2 || !!point;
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
              <button class="mini-btn" aria-label={backsOut ? (at === null ? "Cancel new stop" : "Keep it as it is") : `${pts.length > 2 ? "Remove" : "Clear"} ${name}`}
                onClick={() => (backsOut ? cancelPick() : removePoint(at!))}><Close size={16} /></button>
            )}
            {!isLoop && !active && rows.length > 1 && grip(i, name)}
          </div>
        );
      })}
      <span class="sr" role="status">{moved}</span>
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
  const stops = pts.length - 2, along = routeSections.value.length;
  const between = [stops || !along ? `${stops || "No"} stop${stops === 1 ? "" : "s"}` : "", along ? `${along} connector${along === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  return (
    <button class="stops-summary" onClick={onOpen} aria-label={`${pts[0]?.label ?? "Start"} to ${pts[pts.length - 1]?.label ?? "destination"}, ${between}. Show all stops`}>
      <span class="summary-line"><span class="ellipsis">{pts[0]?.label ?? "Start"}</span><span aria-hidden="true">→</span><span class="ellipsis">{pts[pts.length - 1]?.label ?? "Destination"}</span></span>
      <span class="summary-stops">{between}</span>
    </button>
  );
}
