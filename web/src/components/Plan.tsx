import { useEffect, useRef, useState } from "preact/hooks";
import type { RouteResult } from "@kayuh/router";
import { api, type CrewSummary } from "../api.ts";
import { fromPlanner } from "../share/source.ts";
import { ensureSaved, toNewRoute } from "../savedRoutes.ts";
import {
  added, cancelPick, cap, changePoint, current, groupCap, justSet, me, mode, openGroupRide, place, planError, planning, points, refreshMe, results, reverseRoute,
  routeName, routeSections, savedRouteId, screen, selected, settings, sharedName, shortfall, showToast, startRide, target, toggleNewStop,
} from "../state.ts";
import { canCancel } from "../stops.ts";
import { duration, km, OPERATOR_NAMES } from "../util.ts";
import { view as connecting, backOut, closePicker } from "../picker.ts";
import { Compass, Sheet, TierBar } from "./common.tsx";
import { ConnectorPanel, ConnectorsButton } from "./Connectors.tsx";
import { Back, Bookmark, Check, ChevronDown, ChevronUp, Close, Pin, Plus, Share, Swap, Timer } from "./Icons.tsx";
import type { MapView } from "../map.ts";
import { planPadding } from "../viewport.ts";
import { SearchSheet } from "./SearchSheet.tsx";
import { ShareSheet } from "./ShareSheet.tsx";
import { shortWords, StopList, StopsSummary, targetWords } from "./StopList.tsx";

const PROFILE_LABEL = { nicest: "Nicest", balanced: "Balanced", direct: "Direct" } as const;
const PROFILE_NOTE = {
  nicest: "Stays on park connectors and cycling paths wherever it can, even if that's longer.",
  balanced: "Takes some footpaths and quiet roads when they save real distance.",
  direct: "The shortest legal way: more roads, footpaths and lights.",
} as const;

const pct = (r: RouteResult, ...tiers: number[]) => Math.round((100 * tiers.reduce((a, t) => a + r.tierM[t], 0)) / Math.max(1, r.distanceM));

/** What the selected option is for, and what it trades against the nicest one. */
function explainOption(r: RouteResult, all: RouteResult[]): string {
  const nicest = all.find((x) => x.profile === "nicest");
  if (!nicest || nicest === r) {
    return all.length > 1 ? PROFILE_NOTE.nicest : `${PROFILE_NOTE.nicest} The other options found the same route here.`;
  }
  const dKm = (r.distanceM - nicest.distanceM) / 1000;
  const dMin = Math.round((r.timeS - nicest.timeS) / 60);
  const parts = [
    `${dKm < 0 ? "" : "+"}${dKm.toFixed(1)} km`,
    dMin === 0 ? "same time" : `${dMin < 0 ? "" : "+"}${dMin} min`,
    `PCN and cycling paths ${pct(nicest, 0, 1)}% → ${pct(r, 0, 1)}%`,
  ];
  if (r.tierM[5] > 50) parts.push(`${pct(r, 5)}% on roads`);
  return `${PROFILE_NOTE[r.profile]} Compared with Nicest: ${parts.join(", ")}.`;
}
const AMENITY_LABEL: Record<string, string> = { water: "water", toilet: "toilet", hawker: "hawker centre", mrt: "MRT", bike_shop: "bike shop" };

const shareSummary = (r: RouteResult) =>
  `${km(r.distanceM)} km · ${duration(r.timeS)} · ${Math.round((100 * (r.tierM[0] + r.tierM[1])) / Math.max(1, r.distanceM))}% on park connectors and cycling paths`;

const LOWERED = "calc(168px + var(--safe-bottom))";

export function Plan({ map }: { map: MapView | null }) {
  const [searching, setSearching] = useState(false);
  const [listOpen, setListOpen] = useState(true);
  const [groupForm, setGroupForm] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const r = current.value;
  const isLoop = mode.value === "loop";
  const capMin = cap.value;
  const op = OPERATOR_NAMES[settings.value.operator];
  const pts = points.value;
  const t = target.value;
  // The park connector picker takes over the panel, and folds the stop list to give the map room.
  const picking = !!connecting.value;
  const words = t && !picking ? targetWords(t, pts) : null;
  const cancellable = canCancel(pts, t);
  // With a stop or more the list gets tall: let it fold to one line. It opens again whenever a row is waiting.
  const collapsible = !isLoop && pts.length + routeSections.value.length >= 3 && !t;
  const collapsed = picking || (collapsible && !listOpen);
  const busy = planning.value;

  // Changing a place: keep its pin in the part of the map that shows.
  const moving = t?.kind === "set" && !searching ? pts[t.at] : null;
  useEffect(() => {
    if (moving) map?.reveal(moving.ll, { top: top.current?.getBoundingClientRect().bottom ?? 200, bottom: 180 });
  }, [moving]);

  // The list folding, or the panel coming down for a map tap, changes how much map shows.
  const waiting = !!t && !picking;
  useEffect(() => { if (r) map?.refitRoute(r, planPadding(waiting)); }, [collapsed, waiting]);

  // Show the connector that was just added, in the list and at the top of the panel.
  const news = added.value;
  useEffect(() => { if (news) setListOpen(true); }, [news]);

  // Escape backs out of the row being filled in, like the Cancel button.
  useEffect(() => {
    if (!cancellable || searching || sharing || groupForm) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") cancelPick(); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [cancellable, searching, sharing, groupForm]);

  // Keyboard and screen reader: go to the new row, and back to the button when it closes with nothing else focused.
  const adding = t?.kind === "insert";
  useEffect(() => {
    if (!adding) return;
    const focus = (sel: string) => document.querySelector<HTMLElement>(`.plan-top ${sel}`)?.focus({ preventScroll: true });
    focus("[data-active-row]");
    return () => { if (document.activeElement === document.body) focus(".head-bar .btn"); };
  }, [adding]);

  const search = (at: number | null) => {
    if (at !== null) changePoint(at);
    setSearching(true);
  };
  const back = () => {
    if (picking) return backOut();
    // Part way through a new stop or a change, Back undoes that and keeps the route.
    if (cancellable && t?.kind !== "extend") return cancelPick();
    cancelPick();
    screen.value = "discover";
    sharedName.value = null;
    groupCap.value = null;
  };
  const save = async (route: RouteResult) => {
    setSaving(true);
    await ensureSaved(route).then(() => showToast("Saved to Routes")).catch((e) => showToast(e.message));
    setSaving(false);
  };

  const backButton = <button class="icon-btn soft" aria-label="Back" onClick={back}><Back /></button>;
  return (
    <>
      <div class="plan-top" ref={top}>
        {isLoop ? (
          <div class="plan-head raised-card" data-tour="plan-stops">
            {backButton}
            <StopList onSearch={search} />
          </div>
        ) : (
          <div class="plan-head raised-card stacked" data-tour="plan-stops">
            <div class="head-bar">
              {backButton}
              {collapsed ? <StopsSummary onOpen={() => { closePicker(); setListOpen(true); }} /> : <strong class="head-title">{cancellable ? words!.title : ""}</strong>}
              {!cancellable && !collapsed && (
                <button class="icon-btn soft" aria-label="Reverse route" disabled={!pts.some(Boolean)} onClick={reverseRoute}><Swap /></button>
              )}
              {collapsible && !picking && (
                <button class="icon-btn soft" aria-label={collapsed ? "Show all stops" : "Hide the stop list"} aria-expanded={!collapsed}
                  onClick={() => setListOpen(collapsed)}>
                  {collapsed ? <ChevronDown /> : <ChevronUp />}
                </button>
              )}
              {!collapsed && (
                <button class="btn secondary sm" onClick={() => {
                  if (cancellable) return cancelPick();
                  toggleNewStop();
                  setListOpen(true);
                }}>
                  {!cancellable ? <><Plus /> Add stop</> : t!.kind === "extend" ? "Done" : "Cancel"}
                </button>
              )}
            </div>
            {!collapsed && <StopList onSearch={search} />}
          </div>
        )}
        <div class="map-line">
          {words && <div class="map-hint" key={words.hint}><Pin size={16} />{words.hint}</div>}
          <Compass onClick={() => map?.rotateTo(0)} />
          {!isLoop && (!cancellable || t?.kind === "extend") && <ConnectorsButton />}
        </div>
        <span class="sr" role="status">
          {justSet.value ? `Set to ${justSet.value.label}` : words ? `${words.title}. Search, or tap the map.` : ""}
        </span>
      </div>

      {picking ? <ConnectorPanel map={map} /> : (
      <Sheet class={r ? "sheet plan-sheet" : "sheet plan-sheet compact"} peek={r ? 200 : 96} lower={r && t ? LOWERED : undefined}>
        {news && (
          <div class="banner ok added" role="status"><Check /><span>{news.text}</span><button class="link-btn" onClick={news.undo}>Undo</button></div>
        )}
        {sharedName.value && <div class="banner info">Shared route: {sharedName.value}</div>}
        {planning.value && !r && <div class="muted center pad">Finding the nicest paths…</div>}
        {planError.value && <div class="banner warn">{planError.value}</div>}
        {!r && !planning.value && !planError.value && (
          <div class="muted center pad">Choose {isLoop ? "where to start" : pts[0] ? "a destination" : pts[pts.length - 1] ? "a start" : "a start and a destination"} to see routes.</div>
        )}
        {r && (
          <>
            {results.value.length > 1 && (
              <div class="segmented" role="group" aria-label="Route options">
                {results.value.map((alt, i) => (
                  <button key={i} class={i === selected.value ? "seg active" : "seg"} aria-pressed={i === selected.value}
                    onClick={() => (selected.value = i)}>
                    <span class="seg-title">{isLoop ? `Loop ${i + 1}` : PROFILE_LABEL[alt.profile]}</span>
                    <span class="seg-sub">{km(alt.distanceM)} km · {duration(alt.timeS)}</span>
                  </button>
                ))}
              </div>
            )}
            {!isLoop && <p class="option-note">{explainOption(r, results.value)}</p>}
            <div class="stats">
              <div><span class="big">{km(r.distanceM)}</span><span class="unit"> km</span></div>
              <div><span class="big">{duration(r.timeS).replace(" min", "")}</span><span class="unit">{duration(r.timeS).endsWith("min") ? " min" : ""}</span></div>
              <div class="muted">{r.signals} traffic light{r.signals === 1 ? "" : "s"}{r.walkS >= 60 ? ` · +${Math.round(r.walkS / 60)} min walk` : ""}</div>
            </div>
            <TierBar tierM={r.tierM} labels />
            {capMin && (
              <div class="banner ok">
                <Timer />
                {r.legs.length === 1
                  ? `One ${op} ride, under your ${capMin} free minutes`
                  : groupCap.value
                    ? `${r.legs.length} legs, each within the group's shortest free ride (${capMin} min)`
                    : `${r.legs.length} legs, each meant to fit your ${capMin}-min free ${op} ride`}
              </div>
            )}
            {routeSections.value.map((x, i) => {
              const short = shortfall(r, i);
              return short && <div key={x.key} class="banner warn">{shortWords(short, ` of ${x.name}`)}. The rest is not on a path Kayuh can use.</div>;
            })}
            {r.warnings.filter((w) => !/chosen section/.test(w)).map((w) => <div key={w} class="banner warn">{w}</div>)}

            <ol class="legs" aria-label="Legs">
              <li class="leg start-leg">
                <div class="leg-rail"><span class="leg-dot start" /><span class="rail" /></div>
                <div class="leg-body">
                  <div class="leg-title"><span>Start at {r.legs[0].from.name || "your start"}</span></div>
                  <div class="muted">{r.legs[0].from.walkM ? `${r.legs[0].from.walkM} m walk from your point` : "Unlock your bike here"}</div>
                </div>
              </li>
              {r.legs.map((leg, i) => {
                const last = i === r.legs.length - 1;
                const extras = [leg.to.parking?.c ? "sheltered" : "", ...(leg.to.amenities ?? []).map((a) => AMENITY_LABEL[a])].filter(Boolean);
                return (
                  <li key={i} class="leg">
                    <div class="leg-rail"><span class={last ? "leg-num last" : "leg-num"}>{i + 1}</span>{!last && <span class="rail" />}</div>
                    <div class="leg-body">
                      <div class="leg-title"><span>to {leg.to.name || "destination"}</span><span>{Math.round(leg.timeS / 60)} min</span></div>
                      <div class={leg.overCap ? "warn-text" : "muted"}>
                        {km(leg.distanceM)} km{leg.to.parking ? " · park here" : ""}{extras.length ? ` · ${extras.join(" · ")}` : ""}
                        {leg.overCap && capMin ? ` · ${Math.ceil(leg.timeS / 60 - capMin)} min over the free ride` : ""}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </Sheet>
      )}

      {/* Off while a changed route is being worked out: until then the panel still shows the previous one. */}
      {r && !picking && (
        <div class="action-bar" aria-busy={busy}>
          <button class="btn secondary" aria-pressed={!!savedRouteId.value} disabled={busy || saving} onClick={() => save(r)}>
            <Bookmark fill={savedRouteId.value ? "currentColor" : "none"} /> {savedRouteId.value ? "Saved" : "Save"}
          </button>
          <button class="btn secondary" data-tour="plan-share" disabled={busy} onClick={() => setSharing(true)}><Share /> Share</button>
          <button class="btn primary grow" data-tour="ride-button" disabled={busy} onClick={() => startRide(r)}>{busy ? "Updating…" : "Start ride"}</button>
        </div>
      )}

      {sharing && r && (
        <ShareSheet name={routeName()} summary={shareSummary(r)} routeId={() => ensureSaved(r)} load={() => fromPlanner(r)}
          onGroupRide={() => { setSharing(false); setGroupForm(true); }} onClose={() => setSharing(false)} />
      )}
      {groupForm && r && <GroupRideForm route={r} onClose={() => setGroupForm(false)} />}
      {searching && t && (
        <SearchSheet title={targetWords(t, pts).title} onPick={(p) => { setSearching(false); place(p); }}
          onMap={() => setSearching(false)}
          onClose={() => { setSearching(false); if (t.kind !== "extend") cancelPick(); }} />
      )}
    </>
  );
}

/** Next Saturday, 7:30 am local time, as a datetime-local value. */
function nextSaturdayMorning(): string {
  const d = new Date();
  d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7));
  d.setHours(7, 30, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function GroupRideForm({ route, onClose }: { route: RouteResult; onClose: () => void }) {
  const [crews, setCrews] = useState<CrewSummary[] | null>(null);
  const [crewId, setCrewId] = useState("");
  const [title, setTitle] = useState(routeName().slice(0, 80));
  const [at, setAt] = useState(nextSaturdayMorning());
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const signedIn = me.value?.signedIn;

  useEffect(() => {
    if (!me.value) refreshMe();
    api.crews().then((c) => { setCrews(c); setCrewId(c[0]?.id ?? ""); }).catch((e) => setError(e.message));
  }, []);

  const start = route.legs[0].from;
  return (
    <div class="sheet-full" role="dialog" aria-label="Plan a group ride">
      <div class="search-head">
        <strong class="lg grow" style={{ alignSelf: "center" }}>Ride this with your crew</strong>
        <button class="icon-btn" aria-label="Close" onClick={onClose}><Close /></button>
      </div>
      <form class="form-body" onSubmit={async (e) => {
        e.preventDefault();
        try {
          const { id } = await api.planGroupRide(crewId, {
            title: title.trim(), startsAt: new Date(at).toISOString(), notes: notes.trim() || undefined,
            meet: { lon: start.lon, lat: start.lat, name: start.name || "Start" },
            route: { ...toNewRoute(route), profile: route.profile },
          });
          showToast("Group ride planned");
          onClose();
          openGroupRide(id);
        } catch (err) { setError((err as Error).message); }
      }}>
        {error && <div class="banner warn">{error}</div>}
        {signedIn === false && <div class="banner info">Sign in first: open the Crew tab.</div>}
        {crews?.length === 0 && (
          <div class="banner info">You're not in a crew yet. <button type="button" class="link-btn" onClick={() => { onClose(); openCrewList(); }}>Start one</button></div>
        )}
        {!!crews?.length && (
          <label class="field"><span>Crew</span>
            <select value={crewId} onChange={(e) => setCrewId((e.target as HTMLSelectElement).value)}>
              {crews.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        <label class="field"><span>Title</span>
          <input required maxLength={80} value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field"><span>When</span>
          <input type="datetime-local" required value={at} onInput={(e) => setAt((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field"><span>Notes (optional)</span>
          <textarea rows={3} maxLength={500} value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
            placeholder="Breakfast at Changi Village after?" />
        </label>
        <p class="muted small">Meeting point: {start.name || "the route's start"}. Everyone's free-ride limit is checked, and the route is split for the shortest one.</p>
        <button class="btn primary" disabled={!crewId}>Plan group ride</button>
      </form>
    </div>
  );
}

function openCrewList() {
  screen.value = "crew";
}
