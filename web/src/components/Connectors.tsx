/** The park connector picker: the button on the planner's map, and the panel under it. See picker.ts. */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { LonLat } from "@kayuh/router";
import { LOOP_AREAS, places, pointOnLine, shortName, whereOn, type Connector, type ConnectorPath } from "../connectors.ts";
import { ConnectorMap } from "../connectorMap.ts";
import type { MapView } from "../map.ts";
import {
  addPart, addWhole, backOut, browseLoop, closePicker, connectorById, data, inView, isWhole, loop, loopName, openPart, openPicker, partLength, selectPath, shown,
  shownLength, stepEnd, stepTo, turnRound, view, wholePath, type End, type Part, type View,
} from "../picker.ts";
import { router } from "../routerClient.ts";
import { FOLLOWED_ENOUGH } from "../state.ts";
import { decodePolyline, km } from "../util.ts";
import { TierBar } from "./common.tsx";
import { shortWords } from "./StopList.tsx";
import { Back, ChevronLeft, ChevronRight, Close, Connector as Glyph, Swap } from "./Icons.tsx";
import "./connectors.css";

export function ConnectorsButton() {
  const v = view.value;
  // While the ends are being dragged the map needs the room; Back leaves.
  if (v?.kind === "part") return null;
  return (
    <button class={`btn sm conn-toggle${v ? " on" : ""}`} data-tour="plan-connectors" aria-pressed={!!v} onClick={() => (v ? closePicker() : openPicker())}>
      <Glyph /> Connectors
    </button>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function ConnectorPanel({ map }: { map: MapView | null }) {
  const v = view.value!;
  const ready = data.value;
  const loopId = loop.value;
  const panel = useRef<HTMLDivElement>(null);
  const drawn = useRef<ConnectorMap | null>(null);

  // The part of the map nothing covers: below the stop list, above the panel, and not under the buttons or pins.
  const area = () => {
    const box = (sel: string) => [...document.querySelectorAll(sel)].map((el) => el.getBoundingClientRect());
    const at = map!.map.getContainer().getBoundingClientRect();
    const top = box(".plan-top .plan-head")[0]?.bottom ?? 80;
    return {
      area: { x0: 6, x1: at.width - 6, y0: top - at.top + 4, y1: (panel.current?.getBoundingClientRect().top ?? at.bottom) - at.top - 6 },
      taken: box(".conn-toggle, .plan-top .compass, .map .pin").map((r) => ({ x0: r.left - at.left - 2, y0: r.top - at.top - 2, x1: r.right - at.left + 2, y1: r.bottom - at.top + 2 })),
    };
  };

  useEffect(() => {
    if (!map || !ready) return;
    const cm = new ConnectorMap(map, area);
    cm.start().then(() => { drawn.current = cm; cm.setConnectors(shown.value); cm.setView(view.value ?? { kind: "browse" }); show(view.value); });
    return () => { cm.stop(); drawn.current = null; };
  }, [map, ready]);

  /** Bring what is being looked at into view. */
  const show = (now: View | null) => {
    const cm = drawn.current;
    if (!cm || !now) return;
    if (now.kind === "card") cm.fit(connectorById(now.id)?.paths[now.path].line ?? []);
    if (now.kind === "part") cm.fit(now.part.path.line);
  };

  useEffect(() => {
    drawn.current?.setConnectors(shown.value);
    if (loopId) drawn.current?.fit(shown.value.flatMap((c) => c.paths.flatMap((p) => p.line)), true);
  }, [loopId]);
  const showing = v.kind === "card" ? `${v.id}/${v.path}` : v.kind;
  useEffect(() => { drawn.current?.setView(v); }, [v]);
  useEffect(() => { show(v); }, [showing]);

  // The map credit, name tags and the space left for lines all follow the height of the panel.
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      document.documentElement.style.setProperty("--panel-up", `${el.offsetHeight}px`);
      drawn.current?.layOutTags();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [v.kind === "loops"]);

  // What was tapped has gone from the screen by now, so put a keyboard or screen reader at the top of what replaced it.
  const first = useRef(true);
  useEffect(() => {
    if (!first.current || v.kind !== "browse") document.querySelector<HTMLElement>("[data-conn-title]")?.focus({ preventScroll: true });
    first.current = false;
  }, [showing, loopId]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") backOut(); };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>(".conn-toggle")?.focus({ preventScroll: true });
    };
  }, []);

  if (v.kind === "loops") return <LoopList />;
  const c = v.kind === "card" ? connectorById(v.id) : undefined;
  return (
    <div class="sheet conn-panel" ref={panel} role="region" aria-label="Park connectors">
      {!ready ? <div class="muted center pad" role="status">Loading park connectors…</div>
        : v.kind === "choose" ? (
          <>
            <Head title={`${plural(v.hits.length, "connector")} ${v.hits.length === 1 ? "is" : "are"} close together here`} />
            <ul class="conn-choices">
              {v.hits.map((h, i) => {
                const x = connectorById(h.id)!;
                return (
                  <li key={h.id}><button onClick={() => selectPath(h.id, h.path)}>
                    <span class="conn-number" aria-hidden="true">{i + 1}</span><strong>{x.name}</strong><span>{km(x.paths[h.path].m)} km</span><ChevronRight />
                  </button></li>
                );
              })}
            </ul>
          </>
        ) : c && v.kind === "card" ? <Card key={c.id} c={c} path={v.path} />
          : v.kind === "part" ? <Section part={v.part} onStep={(ll) => drawn.current?.reveal(ll)} />
            : <Browse />}
    </div>
  );
}

function Head({ title, note, children }: { title: string; note?: string; children?: ComponentChildren }) {
  return (
    <div class="conn-head">
      <div>
        <h2 tabIndex={-1} data-conn-title>{title}</h2>
        {note && <p>{note}</p>}
      </div>
      {children}
    </div>
  );
}

const closeCard = <button class="icon-btn conn-close" aria-label="Close" onClick={backOut}><Close size={20} /></button>;

function Browse() {
  const n = inView.value.length, id = loop.value;
  return (
    <>
      {id
        ? <Head title={loopName(id)} note={`${plural(shown.value.length, "connector")}. Tap a name or a line.`}>{closeCard}</Head>
        : <Head title={n ? `${plural(n, "park connector")} in view` : "No park connectors in view"} note={n ? "Tap a name or a line to look at it." : "Move the map, or start from a loop."} />}
      <span class="sr" role="status">{id ? loopName(id) : `${plural(n, "park connector")} in view`}</span>
      <button class="btn secondary" onClick={() => (view.value = { kind: "loops" })}>{id ? "Choose another loop" : "Browse the six loops"}</button>
    </>
  );
}

const compass = /^(North|East|South|West) end$|^(Start|End) of path$/;
/** Where a path runs, from the places at its ends. Empty when neither is known. */
function runs(p: ConnectorPath): string {
  const ends = places(p);
  const [a, b] = [ends[0].name, ends[ends.length - 1].name].map((n) => (compass.test(n) ? "" : n));
  return a && a === b ? `Around ${a}` : a && b ? `${a} to ${b}` : a || b ? `From ${a || b}` : "";
}

/** What riding a path is like: its path types, and how much of it can be ridden. Null when it can't be planned. */
type Ride = { tierM: number[]; followedM: number; lengthM: number } | null;
const rides = new Map<ConnectorPath, Promise<Ride>>();
const rideOf = (p: ConnectorPath) => {
  let r = rides.get(p);
  // Planned end to end like any section, so the figures are what the rider would get.
  if (!r) rides.set(p, (r = router.plan({ points: [p.line[0], p.line[p.line.length - 1]], along: [{ after: 0, line: p.line }], capMinutes: null, snapToParking: false })
    .then(([best]) => (best?.sections?.[0] ? { tierM: best.tierM, ...best.sections[0] } : null)).catch(() => null)));
  return r;
};

function Card({ c, path }: { c: Connector; path: number }) {
  const p = c.paths[path], n = c.paths.length;
  const [known, setKnown] = useState<{ p: ConnectorPath; ride: Ride } | null>(null);
  useEffect(() => { let live = true; rideOf(p).then((ride) => live && setKnown({ p, ride })); return () => { live = false; }; }, [p]);
  const ride = known?.p === p ? known.ride : undefined;
  const short = ride && ride.followedM < FOLLOWED_ENOUGH * ride.lengthM;
  const loops = c.loops.map(loopName).filter(Boolean);
  const where = runs(p);
  return (
    <>
      <Head title={c.name} note={loops.length ? `Part of the ${loops.join(" and ")}` : "Not on one of the six loops"}>{closeCard}</Head>
      <div class="conn-length">
        <span><span class="big">{km(p.m)}</span><span class="unit"> km</span></span>
        {n === 1 && where && <span class="muted">{where}</span>}
        {n > 1 && (
          <div class="conn-paths" role="group" aria-label={`${n} separate paths`}>
            <button class="icon-btn" aria-label="Previous path" onClick={() => selectPath(c.id, (path + n - 1) % n)}><ChevronLeft /></button>
            <span role="status"><strong>{path ? `Path ${path + 1} of ${n}` : `Main path, 1 of ${n}`}</strong>{where && <small>{where}</small>}</span>
            <button class="icon-btn" aria-label="Next path" onClick={() => selectPath(c.id, (path + 1) % n)}><ChevronRight /></button>
          </div>
        )}
      </div>
      {short ? <div class="conn-mix short">{shortWords(ride)}.</div>
        : ride ? <TierBar tierM={ride.tierM} height={8} labels />
          : <div class="conn-mix">{ride === null ? "Path types aren't known here." : ""}</div>}
      <div class="conn-buttons">
        {p.m >= 300 && <button class="btn secondary" onClick={() => openPart(c.id, path)}>Use a section</button>}
        <button class="btn primary" onClick={() => addWhole(c.id, path)}>{n > 1 ? "Add" : "Add all"} {km(p.m)} km</button>
      </div>
    </>
  );
}

function Section({ part, onStep }: { part: Part; onStep: (ll: LonLat) => void }) {
  const whole = isWhole(part), length = km(shownLength(part));
  const step = (end: End, dir: 1 | -1) => {
    const m = stepTo(part, end, dir);
    stepEnd(end, dir);
    if (m !== null) onStep(pointOnLine(part.path, m));
  };
  const row = (end: End, label: string) => {
    const where = whereOn(part.path, part[end]).text;
    return (
      <div class="conn-step" role="group" aria-label={`${label}: ${where}`}>
        <span class={`conn-step-label ${end}`}>{label}</span>
        <div>
          <button class="icon-btn" aria-label={`${label} earlier`} disabled={stepTo(part, end, -1) === null} onClick={() => step(end, -1)}><ChevronLeft /></button>
          <strong>{where}</strong>
          <button class="icon-btn" aria-label={`${label} later`} disabled={stepTo(part, end, 1) === null} onClick={() => step(end, 1)}><ChevronRight /></button>
        </div>
      </div>
    );
  };
  return (
    <>
      <Head title={shortName(part.name)} note="Drag the ends, or step between places.">
        <button class="icon-btn soft" aria-label="Ride it the other way" onClick={turnRound}><Swap size={20} /></button>
      </Head>
      <div class="conn-steps">{row("on", "Get on")}{row("off", "Get off")}</div>
      <span class="sr" role="status">{length} km, from {whereOn(part.path, part.on).text} to {whereOn(part.path, part.off).text}</span>
      <div class="conn-buttons">
        {!whole && <button class="btn secondary narrow" onClick={wholePath}>All</button>}
        <button class="btn primary" disabled={partLength(part) < 1} onClick={addPart}>{part.editing !== null ? "Use" : whole ? "Add all" : "Add"} {length} km</button>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ the six loops

/** Outline of the main island, simplified from OpenStreetMap to about 150 m. Only for the little loop maps. */
const ISLAND = "mxlGqdqyR{FlfBam@bqAqz@vn@qZoCsqAbzArDpMk]pH`D`q@lPf\\}xAxmCzOlg@~g@hj@gOhf@e{@q_@sqAho@b@zs@nLiFyJxJwe@c@z]oLoLiXwSrDaz@d{AnUb[{XeNcWvi@p_@pQeSvNfOlU{]cWiOfXfJloAhXaMeWlPhFxSrzBf_Eya@rMt`@wEzaAfj@hF~oA{Tjb@lGlb@cIjBfJzFwW}Bsh@zj@lGnl@uRbIfJvr@jTlg@pcArcApc@dmBhX`Vb{@zOlGmGtr@v`AxSiFhsAnLnZhXddAb[{FfJnLvJ~fCrcA{FpH|KdNvWoL|PxSnCcIlYvEloBplAh]jB|BuI__@kK`DoLddCzs@rqAqHdw@zx@uWP`vAnU?cR|T??zXrDiX~Y?b@hX?kf@zO?Pbd@b@_Q|PP?lPb@mPpQQt@~P?}f@zO??rh@pgCc@pQcRjt@_oEyj@ieB{Xn^QzvEio@??{_Ecv@?QpjEui@??s~BqQah@ad@??tgDwi@??oaDav@Qc@`Vix@}ByAum@k]eNucDn}Aw`@wNdWkKhFoUud@}f@tImLrh@xa@`VoU|G`Dol@_q@v`@nLtWl^zFuEoLwNhOnL{FiOxJ|KcIkKlGiFfJxJgJoLtIoL`MdNqHySd`@og@nQuIjKxJgs@y|@a_@|]oc@lCyAuW`[kBlb@s_@cR|BdNaMaDgJmy@jKiOqH~bAeNgJy|@ui@mGc@eNde@k]u@if@ga@t@aDeNtdAkBsMkBP_~@kk@`z@aMc@nu@q~AqHgJlPedAkKeWlPjBtIm^_Qsz@pZmYxX`Mhj@ogAp_@tRam@fnAjB|Tx\\lPlkAe_Ce`Aye@nc@u{@hsA~p@lYgj@{eBi|@hx@g|@cWcInHkTaI_Q|Ywi@ga@_lAc@ol@rd@ah@uWtI{F_Hrd@{a@ijAgA|Tui@r[eNaRrDgw@chAmUb@uIaM~GuWgnAccBgiB}uI}Bol@}Tei@}KccCjTcIlGzFkKci@`Vum@iFum@|Ksd@qH_Qy\\sD?gn@kYPQoc@jYc@u@sVav@fAPnu@mYdNsuCqcA}]u@zXgw@za@qHye@pHq~AdlD~GnU{FtWmUgOqH`RquArh@{X|fAtRuNiOh]jBfw@`v@dw@";
const BOX = { w: 96, h: 58, lon: 103.6, lat: 1.472, k: 96 / 0.44 };
const draw = (line: LonLat[], every = 1) => line.filter((_, i) => i % every === 0 || i === line.length - 1)
  .map(([lon, lat], i) => `${i ? "L" : "M"}${((lon - BOX.lon) * BOX.k).toFixed(1)} ${((BOX.lat - lat) * BOX.k).toFixed(1)}`).join("");

function LoopList() {
  const d = data.value!;
  const island = useMemo(() => `${draw(decodePolyline(ISLAND))}Z`, []);
  const near = new Set(d.connectors.filter((c) => inView.value.includes(c.id)).flatMap((c) => c.loops));
  const rows = useMemo(() => d.loops.map((l) => {
    const list = d.connectors.filter((c) => c.loops.includes(l.id));
    return { ...l, n: list.length, path: list.flatMap((c) => c.paths.map((p) => draw(p.line, 4))).join("") };
  }), [d]);
  return (
    <div class="sheet-full" role="dialog" aria-modal="true" aria-label="Connector loops">
      <div class="conn-loops-head">
        <button class="icon-btn soft" aria-label="Back to the map" onClick={backOut}><Back /></button>
        <h2 tabIndex={-1} data-conn-title>Connector loops</h2>
      </div>
      <p class="conn-loops-note">Pick a loop to see it on the map, then tap the part you want.</p>
      <ul class="conn-loops">
        {rows.map((l) => (
          <li key={l.id}><button onClick={() => browseLoop(l.id)}>
            <svg width={BOX.w} height={BOX.h} viewBox={`0 0 ${BOX.w} ${BOX.h}`} aria-hidden="true"><path d={island} fill="#DFE4DD" /><path d={l.path} fill="none" stroke="#17804F" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
            <span class="conn-loop-name"><strong>{l.name.replace(/ Loop$/, "")}</strong><small>{LOOP_AREAS[l.id]}</small>
              <small>{plural(l.n, "connector")}{near.has(l.id) && <b>, in view now</b>}</small></span>
            <ChevronRight />
          </button></li>
        ))}
      </ul>
    </div>
  );
}
