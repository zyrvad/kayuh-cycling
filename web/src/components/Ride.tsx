import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { haversine, type Instruction, type LonLat, type Poi, type RouteResult } from "@kayuh/router";
import { clearActiveRide, isStillOpen, loadActiveRide, rideEndAt, saveActiveRide, type ActiveRide } from "../activeRide.ts";
import type { MapView } from "../map.ts";
import { pinName, rideTitle } from "../places.ts";
import { parkingLabel } from "../pointNames.ts";
import {
  applyRoute, freeLeftS, legElapsedS, legNumber, pauseRide, planLeftM, rankParking, recorderFor, restartLeg, restRequest, resumeRide, rideTimeS,
  setAside, undoLeg, withTrack, type LegUndo, type ParkingSpot,
} from "../rideLegs.ts";
import { deliver, finishRide, queuedRides, rideRecord, type NewRide } from "../rideSave.ts";
import { router } from "../routerClient.ts";
import { bearing, compassState, requestCompass, watchCompass } from "../heading.ts";
import { headingLog, HeadingTracker } from "../headingTracker.ts";
import { buildActiveRide, current, openRide, prefs, refreshPace, results, ridesChanged, rideView, screen, selected, sendRides, settings, showToast, startedRide } from "../state.ts";
import { analyse } from "../track.ts";
import { deleteTrip, finishLater, listTrips } from "../trips.ts";
import { clock, dist, duration, km, OPERATOR_NAMES, timeOfDay } from "../util.ts";
import { appHeight } from "../viewport.ts";
import { Compass } from "./common.tsx";
import { askConfirm } from "./Confirm.tsx";
import { Check, Close, Muted, Pause, Play, Restart, Speaker, Stop, Train, Trash, Turn } from "./Icons.tsx";
import { Choice, RideSheet } from "./RideSheet.tsx";
import "./ride-extras.css";

const OFF_ROUTE_M = 40;
/** Re-route automatically once you've been this far off the route... */
const REROUTE_M = 50;
/** ...for this long: long enough to ignore a GPS wobble or a short detour round an obstacle. */
const REROUTE_AFTER_MS = 15_000;
/** Don't re-route again straight after a re-route. */
const REROUTE_COOLDOWN_MS = 20_000;
/** Save the ride in progress this often, so it survives the app being closed. */
const SAVE_EVERY_MS = 15_000;
/** How long a new leg can be taken back. */
const UNDO_MS = 90_000;
/** Two taps on the bottom buttons closer than this are one tap on a bumpy path. */
const TAP_GAP_MS = 500;
/** Moving this far while paused is probably riding on without having pressed Resume. */
const MOVED_M = 80;
/** Stop waiting for the server after this: the ride is safe on the phone. */
const SEND_WAIT_MS = 12_000;
/** ?sim=8 plays the ride back at 8x speed: handy on a desk with no GPS. */
const SIM = Number(new URLSearchParams(location.search).get("sim") || 0);
const DEBUG = new URLSearchParams(location.search).has("debug");

function pointAt(r: RouteResult, m: number): { ll: LonLat; idx: number } {
  let i = r.cumM.findIndex((c) => c >= m);
  if (i <= 0) return { ll: r.coords[Math.max(0, i)], idx: Math.max(0, i) };
  const [a, b] = [r.coords[i - 1], r.coords[i]];
  const f = (m - r.cumM[i - 1]) / Math.max(0.01, r.cumM[i] - r.cumM[i - 1]);
  return { ll: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], idx: i - 1 };
}

/** Which way the route goes from coords[idx]: towards the point about 25 m further on. */
function routeBearing(r: RouteResult, idx: number): number {
  let j = idx + 1;
  while (j < r.coords.length - 1 && r.cumM[j] - r.cumM[idx] < 25) j++;
  return bearing(r.coords[Math.min(idx, r.coords.length - 2)], r.coords[Math.min(j, r.coords.length - 1)]);
}

/** Path type of the route at coords[idx]. */
function tierAt(r: RouteResult, idx: number): number {
  for (const s of r.segments) if (idx >= s.from && idx < s.to) return s.tier;
  return r.segments.at(-1)?.tier ?? -1;
}

function speak(text: string) {
  if (!("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-SG";
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

let allPois: Poi[] | null = null;

/** A plan being made during the ride, and what to say about it. */
interface Job { why: "off" | "leg" | "spot" | "mrt"; to?: LonLat[]; spot?: LonLat; name?: string }
const PLANNING: Record<Job["why"], string> = {
  off: "Finding a new route from here", leg: "Planning the rest from here", spot: "Finding the way there", mrt: "Finding the way to the MRT",
};
const FAILED: Record<Job["why"], string> = {
  off: "No new route from here. Head back to the line.", leg: "Couldn't plan the rest from here.",
  spot: "Couldn't find a way to that parking.", mrt: "Couldn't find a way to the MRT.",
};

type SheetState =
  | { k: "leg" } | { k: "mrt"; mrt: Poi; dist: number } | { k: "stop" } | { k: "open" }
  | { k: "resume"; then?: () => void }
  | { k: "full"; ride?: NewRide; retry: () => void }
  | { k: "trips" }
  | { k: "done"; later: boolean; leftM: number; id: string; status: "saving" | "saved" | "kept" };

type SpotRow = ParkingSpot & { near: string; kind: string };

/** 12:05, or whole hours once minutes stop meaning much. */
const span = (s: number) => (s < 6000 ? clock(s) : `${Math.floor(s / 3600)} h`);

const lastRidden = (ms: number) => new Date(ms).toLocaleString("en-SG", { weekday: "short", hour: "numeric", minute: "2-digit" });

export function Ride({ map }: { map: MapView | null }) {
  // The ride carries its own copy of the plan (saved to storage), so closing the app or re-routing doesn't lose it.
  // One object, kept whole in this ref and saved whole. `bump` draws it again after a change.
  const [init] = useState<ActiveRide>(() => loadActiveRide() ?? startedRide() ?? { ...buildActiveRide(current.value!), savedAt: Date.now() });
  const ride = useRef<ActiveRide>(init);
  const recorder = useRef(useMemo(() => recorderFor(init), []));
  const [, bump] = useState(0);
  /** Left open for so long that the rider has to say what to do with it. Nothing is saved until then. */
  const stale = useRef(false);
  /** Finished and safely kept: nothing here may touch the stored ride again. */
  const over = useRef(false);
  const busy = useRef(false);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [spots, setSpots] = useState<SpotRow[] | "looking" | null>(null);
  const [undo, setUndo] = useState<{ undo: LegUndo; until: number; leg: number } | null>(null);
  const [planning, setPlanning] = useState<Job | null>(null);
  const [failed, setFailed] = useState<Job | null>(null);
  const [offRoute, setOffRoute] = useState(false);
  const [speed, setSpeed] = useState(0);
  const [moved, setMoved] = useState(false);
  const [away, setAway] = useState(false);
  const [muted, setMuted] = useState(false);
  const [now, setNow] = useState(Date.now());
  const announced = useRef(new Set<number>());
  const offCount = useRef(0);
  const offSince = useRef<number | null>(null);
  const lastReroute = useRef(0);
  /** The latest plan asked for; an answer to an earlier one is ignored. */
  const planSeq = useRef(0);
  const inFlight = useRef(false);
  const lastLL = useRef<LonLat | null>(null);
  const pausedLL = useRef<LonLat | null>(null);
  const lastTap = useRef(0);
  // Heading-up: which way the rider is going. map.camera turns and moves the map.
  const tracker = useRef(new HeadingTracker(DEBUG ? headingLog : undefined));
  // Live values for the GPS callback, which is registered once.
  const mapRef = useRef(map);
  mapRef.current = map;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const set = (r: ActiveRide) => { ride.current = r; bump((n) => n + 1); };
  const say = (text: string) => { if (!mutedRef.current) speak(text); };

  const askStale = () => {
    // The time away is a pause from when it was last saved. Only in memory until the rider answers.
    stale.current = true;
    set(pauseRide(ride.current, ride.current.savedAt));
    setSpots(null);
    setSheet({ k: "open" });
  };
  const persist = () => {
    if (over.current || stale.current || busy.current) return;
    if (isStillOpen(ride.current)) return askStale();
    ride.current = { ...withTrack(ride.current, recorder.current), savedAt: Date.now() };
    saveActiveRide(ride.current);
  };

  // Save the ride regularly and whenever the app goes to the background.
  useEffect(() => {
    if (isStillOpen(ride.current)) askStale();
    const t = setInterval(() => { if (!over.current) setNow(Date.now()); }, 1000);
    const save = setInterval(persist, SAVE_EVERY_MS);
    const onVisibility = () => { if (document.visibilityState === "hidden" || isStillOpen(ride.current)) persist(); };
    document.addEventListener("visibilitychange", onVisibility);
    rideView.value = "heading";
    results.value = [init.route];
    selected.value = 0;
    requestCompass();
    return () => { clearInterval(t); clearInterval(save); document.removeEventListener("visibilitychange", onVisibility); };
  }, []);

  const r = ride.current;
  const route = r.route;
  const paused = r.pausedAt != null;

  // Keep the screen on while riding. Paused, it may sleep.
  useEffect(() => {
    if (paused) return;
    // iPhone drops the wake lock whenever the app goes to the background: ask again on the way back.
    let lock: { release: () => Promise<void>; released?: boolean } | null = null, asking = false, gone = false;
    const stayAwake = () => {
      if (gone || asking || document.visibilityState !== "visible" || (lock && lock.released !== true)) return;
      asking = true;
      (navigator as any).wakeLock?.request("screen")
        .then((l: NonNullable<typeof lock>) => { if (gone) l.release().catch(() => {}); else lock = l; })
        .catch(() => {})
        .finally(() => { asking = false; });
    };
    stayAwake();
    document.addEventListener("visibilitychange", stayAwake);
    return () => { gone = true; lock?.release().catch(() => {}); document.removeEventListener("visibilitychange", stayAwake); };
  }, [paused]);

  // After a reload the map can arrive a moment after the ride screen.
  useEffect(() => {
    if (map) {
      map.camera.onAway = setAway;
      map.camera.onMode = (m) => (rideView.value = m);
      map.camera.setMode(rideView.value === "north" ? "north" : "heading");
      if (tracker.current.heading !== null) map.camera.setHeading(tracker.current.heading);
      if (lastLL.current) map.follow(lastLL.current);
    }
    return () => {
      if (map) { map.endFollow(); map.camera.onAway = () => {}; map.camera.onMode = () => {}; map.setSpots([]); }
      map?.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); map?.setDone([]); map?.rotateTo(0, 600); };
  }, [map]);

  // The rider sits in the middle of what is really free between the panels, whatever they hold right now.
  const topEl = useRef<HTMLDivElement>(null), bottomEl = useRef<HTMLDivElement>(null), spotsEl = useRef<HTMLDivElement>(null);
  const spotsOpen = spots !== null;
  useLayoutEffect(() => {
    let was = "";
    const measure = () => {
      const h = appHeight();
      const panel = bottomEl.current?.getBoundingClientRect();
      // Phone on its side: the panels are a column on the left (ride-extras.css).
      if (panel && window.innerWidth >= 560 && h <= 500) {
        if (was !== (was = `side ${panel.right}`)) map?.setPadding({ top: 0, bottom: 0, left: Math.round(panel.right + 8), right: 0 });
        return;
      }
      const top = Math.round((topEl.current?.getBoundingClientRect().bottom ?? 100) + 8);
      const from = Math.min(bottomEl.current?.getBoundingClientRect().top ?? h, spotsEl.current?.getBoundingClientRect().top ?? h);
      const bottom = Math.round(h - from + 8);
      if (was === `${top},${bottom}`) return;
      was = `${top},${bottom}`;
      map?.setPadding({ top, bottom, left: 0, right: 0 });
      document.documentElement.style.setProperty("--ride-top", `${top}px`);
      document.documentElement.style.setProperty("--ride-up", `${bottom}px`);
    };
    measure();
    const seen = new ResizeObserver(measure);
    for (const el of [topEl.current, bottomEl.current, spotsEl.current, document.querySelector(".app")]) if (el) seen.observe(el);
    return () => seen.disconnect();
  }, [map, spotsOpen]);

  // While stopped, the compass (which way you're facing) may turn the map; moving, GPS does it in onPosition.
  useEffect(() => watchCompass((deg, accuracy) => {
    const h = tracker.current.compass(deg, accuracy, Date.now());
    if (h !== null) map?.camera.setHeading(h);
  }), [map]);

  // ---------------------------------------------------------------- the route

  const herePoint = (): LonLat => lastLL.current ?? recorder.current.samples.at(-1)?.ll ?? ride.current.route.coords[ride.current.idx ?? 0];

  /** Follow the ride's route from its idx on: drawn again, and matched afresh. */
  const showRoute = () => {
    const x = ride.current;
    results.value = [x.route];
    selected.value = 0;
    offCount.current = 0;
    offSince.current = null;
    announced.current.clear();
    setOffRoute(false);
    mapRef.current?.setDone(x.route.coords.slice(0, (x.idx ?? 0) + 1));
  };

  const cancelPlan = () => { planSeq.current++; inFlight.current = false; setPlanning(null); setFailed(null); };

  /** Plan the rest again from where you are without stopping the ride: the leg timer, the track and the stats carry on. */
  const replan = (job: Job) => {
    if (over.current) return;
    const seq = ++planSeq.current;
    inFlight.current = true;
    lastReroute.current = Date.now();
    setPlanning(job);
    setFailed(null);
    const here = herePoint();
    const p = restRequest(ride.current, here, Date.now(), prefs.value, { spot: job.spot, to: job.to });
    if (job.why === "off") say("Re-routing");
    if (job.why === "mrt") say(`Heading to ${job.name || "the MRT"}`);
    router.plan(p.request).then((routes) => {
      if (seq !== planSeq.current || over.current) return;
      const next = applyRoute(job.to ? setAside(ride.current, here) : ride.current, routes, p);
      if (!next) throw new Error("no route");
      set(next);
      showRoute();
      persist();
      const n = next.route.legs.length;
      say(`New route: ${km(next.route.distanceM)} kilometres${n > 1 ? `, ${n} rides` : ""}.`);
      if (job.why === "spot" && job.name) showToast(`Parking: ${job.name}`);
    }).catch(() => { if (seq === planSeq.current && !over.current) setFailed(job); })
      .finally(() => { if (seq === planSeq.current) { inFlight.current = false; setPlanning(null); } });
  };

  const onPosition = (ll: LonLat, kmh: number | null, course: number | null = null, alt: number | null = null, atMs = Date.now(), accuracy: number | null = null) => {
    if (over.current) return;
    const rt = ride.current.route;
    lastLL.current = ll;
    const riding = ride.current.pausedAt == null;
    let bestD = Infinity;
    if (riding) {
      // Search a window ahead of the last match so loops and out-and-backs don't jump around.
      const from = ride.current.idx ?? 0;
      let best = from;
      const end = Math.min(rt.coords.length - 1, from + 400);
      for (let i = Math.max(0, from - 10); i <= end; i++) {
        const d = haversine(ll[0], ll[1], rt.coords[i][0], rt.coords[i][1]);
        if (d < bestD) { bestD = d; best = i; }
      }
      if (bestD > OFF_ROUTE_M) {
        offCount.current++;
        offSince.current ??= atMs;
      } else {
        offCount.current = 0;
        offSince.current = null;
        ride.current = { ...ride.current, idx: best };
        setFailed((f) => (f?.why === "off" ? null : f));
      }
    } else if (!stale.current) {
      pausedLL.current ??= ll;
      if (haversine(...pausedLL.current, ...ll) > MOVED_M) setMoved(true);
    }
    const idx = ride.current.idx ?? 0;
    const onRoute = riding && offCount.current === 0;
    if (riding) {
      recorder.current.add(ll, atMs, alt, kmh, onRoute ? tierAt(rt, idx) : -1);
      setOffRoute(offCount.current >= 3);
      if (kmh !== null) setSpeed(kmh);
      mapRef.current?.setDone(rt.coords.slice(0, idx + 1));
      bump((n) => n + 1);
    }
    mapRef.current?.setMe(ll);
    const h = tracker.current.fix({ ll, t: atMs, now: Date.now(), kmh, course, accuracy, route: onRoute ? routeBearing(rt, idx) : null });
    if (h !== null) mapRef.current?.camera.setHeading(h);
    mapRef.current?.follow(ll);

    // Like a car sat-nav: a sustained detour (your group took another way) gets a new route from here.
    if (riding && !inFlight.current && offSince.current !== null && offCount.current >= 3 && bestD >= REROUTE_M
      && atMs - offSince.current >= REROUTE_AFTER_MS && Date.now() - lastReroute.current >= REROUTE_COOLDOWN_MS) {
      replan({ why: "off" });
    }
  };

  useEffect(() => {
    if (SIM) {
      let on = ride.current.route, m = on.cumM[ride.current.idx ?? 0];
      let simMs = init.startedAt + (recorder.current.samples.at(-1)?.t ?? 0) * 1000;
      const kmh = settings.value.speedKmh;
      const t = setInterval(() => {
        if (ride.current.pausedAt != null || over.current) return;
        const rt = ride.current.route;
        if (rt !== on) { on = rt; m = rt.cumM[ride.current.idx ?? 0]; }
        m = Math.min(rt.distanceM, m + (kmh / 3.6) * SIM * 0.5);
        simMs += 500 * SIM;
        onPosition(pointAt(rt, m).ll, kmh, null, null, simMs);
      }, 500);
      return () => clearInterval(t);
    }
    if (!("geolocation" in navigator)) return;
    const id = navigator.geolocation.watchPosition(
      (p) => onPosition(
        [p.coords.longitude, p.coords.latitude],
        // iOS reports -1 (or null) when it has no speed: unknown, not stopped.
        p.coords.speed != null && Number.isFinite(p.coords.speed) && p.coords.speed >= 0 ? p.coords.speed * 3.6 : null,
        p.coords.heading != null && !Number.isNaN(p.coords.heading) ? p.coords.heading : null,
        p.coords.altitude ?? null,
        p.timestamp,
        p.coords.accuracy ?? null,
      ),
      () => showToast("Location unavailable: allow location access for ride mode"),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, []);

  // ---------------------------------------------------------------- figures

  const rental = r.capMinutes !== null;
  const capS = (r.capMinutes ?? Infinity) * 60;
  const progress = route.cumM[r.idx ?? 0] ?? 0;
  const op = OPERATOR_NAMES[settings.value.operator];
  const leg = route.legs[Math.min(r.legIndex, route.legs.length - 1)];
  const lastLeg = r.legIndex >= route.legs.length - 1;
  const parkAt = r.stopNames?.find((x) => haversine(...x.ll, leg.to.lon, leg.to.lat) < 50)?.name ?? parkingLabel(leg.to.name);
  const toPark = Math.max(0, route.cumM[leg.endIndex] - progress);
  const freeLeft = freeLeftS(r, now);
  const next: Instruction | undefined = route.instructions.find((i) => i.atM > progress + 3);
  const toNext = next ? Math.max(0, next.atM - progress) : 0;
  const atStop = !paused && toPark < 30 && progress > 0;
  const arrived = lastLeg && toPark < 30 && progress > 0;
  const remainingS = Math.max(0, route.timeS * (1 - progress / route.distanceM));
  const spareS = (freeLeft ?? Infinity) - toPark / Math.max(1, settings.value.speedKmh / 3.6);
  const legNo = legNumber(r);
  const legsTotal = r.legsDone + route.legs.length;
  const leftM = planLeftM(r);
  const freeMin = r.capMinutes ?? 0;
  const spare = !rental ? null : spareS >= 0 ? `${Math.round(spareS / 60)} min to spare` : `${Math.ceil(-spareS / 60)} min over`;
  const rentalLeft = freeLeft === null ? "" : freeLeft >= 0 ? `${Math.floor(freeLeft / 60)} free min left.`
    : freeLeft > -3600 ? `It is ${Math.ceil(-freeLeft / 60)} min over.` : "Its free minutes ran out long ago.";
  const riddenM = useMemo(() => (paused && recorder.current.samples.length > 1 ? analyse(recorder.current.samples, recorder.current.legStarts).distanceM : progress), [paused]);

  useEffect(() => {
    if (muted || !next || paused) return;
    const key = route.instructions.indexOf(next);
    if (toNext < 120 && !announced.current.has(key)) {
      announced.current.add(key);
      speak(`In ${Math.round(toNext / 10) * 10} metres, ${next.text}`);
    }
  }, [toNext, muted, paused]);

  useEffect(() => {
    if (muted || freeLeft === null || stale.current || over.current) return;
    const key = 10000 + legNo;
    if (freeLeft < 300 && freeLeft > 0 && !announced.current.has(key)) {
      announced.current.add(key);
      speak(paused ? "Five minutes of free ride left, unless you've ended the rental."
        : `Five minutes of free ride left. Parking in ${Math.round(toPark / 100) * 100} metres.`);
    }
  }, [Math.floor((freeLeft ?? 0) / 10), muted]);

  // ---------------------------------------------------------------- actions

  /** For the buttons used on the move: a second tap straight after the first is ignored. */
  const tap = (go: () => void) => () => {
    const t = Date.now();
    if (busy.current || t - lastTap.current < TAP_GAP_MS) return;
    lastTap.current = t;
    go();
  };
  const closeSheet = () => { lastTap.current = Date.now(); setSheet(stale.current ? { k: "open" } : null); };

  const offerUndo = (u: LegUndo) => setUndo({ undo: u, until: Date.now() + UNDO_MS, leg: legNumber(ride.current) });

  const startLeg = () => {
    // At a planned stop the route already carries on from here. Anywhere else the rest is planned again.
    const planned = atStop && !offRoute;
    const was = restartLeg(ride.current, Date.now(), recorder.current);
    cancelPlan();
    set(was.ride);
    persist();
    offerUndo(was.undo);
    setNow(Date.now());
    closeSheet();
    const x = ride.current;
    say(planned ? `Ride ${legNumber(x)} started. ${Math.round(x.route.legs[x.legIndex].timeS / 60)} minutes to the next parking.` : `Leg ${legNumber(x)} started.`);
    if (!planned) replan({ why: "leg" });
  };

  const undoNewLeg = () => {
    if (!undo) return;
    cancelPlan();
    set(undoLeg(ride.current, undo.undo, recorder.current));
    setUndo(null);
    showRoute();
    persist();
    showToast(`Back on leg ${legNumber(ride.current)}`);
  };

  const pause = () => {
    set(pauseRide(ride.current, Date.now()));
    pausedLL.current = lastLL.current;
    setMoved(false);
    setSpeed(0);
    setSpots(null);
    cancelPlan();
    persist();
    say("Paused");
  };

  const resume = (sameRental: boolean, then?: () => void) => {
    const x = resumeRide(ride.current, Date.now(), sameRental, recorder.current);
    stale.current = false;
    ride.current = { ...x.ride, savedAt: Date.now() };
    set(ride.current);
    persist();
    setNow(Date.now());
    setMoved(false);
    pausedLL.current = null;
    offCount.current = 0;
    offSince.current = null;
    if (x.undo) offerUndo(x.undo);
    closeSheet();
    say(x.undo ? `Leg ${legNumber(ride.current)} started.` : "Ride resumed");
    if (then) then();
    else if (x.undo) replan({ why: "leg" });
  };
  /** Your own bike just carries on; for a rental, only the rider knows if it was ended. */
  const askResume = (then?: () => void) => (ride.current.capMinutes === null ? resume(true, then) : setSheet({ k: "resume", then }));

  const openSpots = async () => {
    setSpots("looking");
    try {
      allPois ??= await router.pois();
      const x = ride.current;
      const found = rankParking(allPois, { here: herePoint(), route: x.route, idx: x.idx ?? 0, freeLeftS: freeLeftS(x, Date.now()), speedKmh: settings.value.speedKmh, limit: 5 });
      // Say where each one is: a landmark or street helps more than the kind of rack.
      const list: SpotRow[] = [], used: string[] = [];
      for (const s of found) {
        const near = await pinName(s.ll, used);
        used.push(near);
        list.push({ ...s, near, kind: parkingLabel(s.name).replace(/\s*\(sheltered\)/, ", sheltered") });
      }
      setSpots((open) => (open === "looking" ? list : open));
    } catch { setSpots((open) => (open === "looking" ? [] : open)); }
  };
  const pickSpot = (s: SpotRow) => {
    lastTap.current = Date.now(); setSpots(null);
    // Its name goes with the ride, for the panel and the next part.
    set({ ...ride.current, stopNames: [...(ride.current.stopNames ?? []).filter((x) => haversine(...x.ll, ...s.ll) > 50), { ll: s.ll, name: s.near }] });
    replan({ why: "spot", spot: s.ll, name: s.near });
  };
  const dropSpot = () => { lastTap.current = Date.now(); setSpots(null); set({ ...ride.current, spot: null }); replan({ why: "leg" }); };
  useEffect(() => {
    map?.setSpots(Array.isArray(spots) ? spots.map((s) => s.ll) : [], (i) => { if (Array.isArray(spots)) pickSpot(spots[i]); });
  }, [map, spots]);

  const showBailout = async () => {
    try { allPois ??= await router.pois(); } catch { return showToast("Couldn't load the MRT stations"); }
    const here = herePoint();
    let best: { mrt: Poi; dist: number } | null = null;
    for (const p of allPois) {
      if (p.k !== "mrt") continue;
      const d = haversine(here[0], here[1], p.lon, p.lat);
      if (!best || d < best.dist) best = { mrt: p, dist: d };
    }
    if (best) setSheet({ k: "mrt", ...best });
  };
  const goToMrt = (mrt: Poi) => {
    const go = () => replan({ why: "mrt", to: [[mrt.lon, mrt.lat]], name: mrt.n });
    if (ride.current.pausedAt != null) askResume(go);
    else { closeSheet(); go(); }
  };

  // ---------------------------------------------------------------- stopping

  /** The ride is safe on this phone. Try the server, but never make the rider wait for it. */
  const send = async (done: Extract<SheetState, { k: "done" }>, force = false) => {
    setSheet({ ...done, status: "saving" });
    const res = await Promise.race([sendRides(force).catch(() => null), new Promise<null>((ok) => setTimeout(ok, SEND_WAIT_MS, null))]);
    const mine = res?.saved.find((s) => s.queuedId === done.id);
    // Gone from the queue without being in this answer: the sync that runs by itself got there first.
    const saved = !!mine || !queuedRides().some((q) => q.id === done.id);
    if (screen.value !== "ride") return;
    if (saved && !done.later) {
      showToast("Ride saved (private)");
      if (mine) openRide(mine.rideId);
      else screen.value = "rides";
    } else setSheet({ ...done, status: saved ? "saved" : "kept" });
  };

  const finish = async (later: boolean) => {
    if (busy.current || over.current) return;
    busy.current = true;
    bump((n) => n + 1);
    try {
      const t = Date.now();
      let x = { ...withTrack(ride.current, recorder.current), savedAt: ride.current.savedAt };
      const rec = recorder.current;
      const from = rec.samples[0]?.ll ?? x.route.coords[0];
      const to = later ? (x.kept?.targets ?? x.targets).at(-1) : herePoint();
      // Names come from Kayuh's own places, which may not have loaded: never hold up saving for them.
      const title = await Promise.race([rideTitle(x.name, from, to).catch(() => x.name), new Promise<string>((ok) => setTimeout(ok, 1500, x.name))]);
      x = { ...x, name: title.slice(0, 80) };
      const opts = { paceFactor: prefs.value.paceFactor, sim: SIM > 0 };
      cancelPlan();
      setSpots(null);
      if (later) {
        const kept = finishLater(x, rec, herePoint(), prefs.value, { now: t, ...opts });
        if ("error" in kept) return setSheet(kept.error === "full" ? { k: "trips" } : { k: "full", retry: () => finish(true) });
        over.current = true;
        send({ k: "done", later, leftM: kept.trip.leftM, id: kept.queued.id, status: "saving" });
      } else {
        const record = rideRecord(x, rec, { name: (x.part ?? 1) > 1 ? `${x.name.slice(0, 70)}, part ${x.part}` : x.name, endAt: rideEndAt(x, t), ...opts });
        const kept = finishRide(record, x, t);
        if (!kept.queued) return setSheet({ k: "full", ride: record, retry: () => finish(false) });
        over.current = true;
        if (x.tripId) deleteTrip(x.tripId);
        send({ k: "done", later, leftM: 0, id: kept.queued.id, status: "saving" });
      }
    } finally {
      busy.current = false;
      bump((n) => n + 1);
    }
  };

  /** No room on the phone to keep it first: hand it straight to the server. The ride stays open until that worked. */
  const direct = useRef(false);
  const sendNow = async (record: NewRide) => {
    if (busy.current) return;
    busy.current = true;
    bump((n) => n + 1);
    try {
      const again = direct.current;
      const id = await deliver(record, again, undefined, () => { direct.current = true; });
      over.current = true;
      if (ride.current.tripId) deleteTrip(ride.current.tripId);
      clearActiveRide();
      refreshPace();
      ridesChanged.value++;
      showToast("Ride saved (private)");
      openRide(id);
    } catch {
      showToast("Couldn't reach Kayuh. Your ride is still open.");
    } finally {
      busy.current = false;
      bump((n) => n + 1);
    }
  };

  const removeTrip = async (id: string, name: string) => {
    if (!(await askConfirm({ title: "Remove this trip?", text: `What's left of ${name} will be gone. Rides you've saved stay.`, action: "Remove trip" }))) return;
    deleteTrip(id);
    finish(true);
  };

  // ---------------------------------------------------------------- screen

  const undoOn = undo && now < undo.until && !paused;
  const notice = paused ? null
    : failed ? { warn: true, text: undoOn && failed.why === "leg" ? `Leg ${undo.leg} started, but the rest couldn't be planned.` : FAILED[failed.why] }
    : undoOn ? { warn: false, text: `Leg ${undo.leg} started${planning ? ". Planning the rest" : rental ? `. ${freeMin} min from now` : ""}` }
    : planning ? { warn: false, text: PLANNING[planning.why] }
    : offRoute ? { warn: true, text: "Off the route" } : null;

  const endChoice = (primary: boolean) => (
    <Choice key="end" title="End ride" primary={primary} disabled={busy.current} onClick={() => finish(false)}
      text={arrived && !r.kept ? "Saves the ride." : r.tripId ? `Saves this part. The ${km(leftM)} km left is dropped.` : `Saves the ride. The ${km(leftM)} km left is dropped.`} />
  );
  const laterChoice = (primary: boolean) => (
    <Choice key="later" title="Finish later" primary={primary} disabled={busy.current} onClick={() => finish(true)}
      text={arrived && !r.kept ? "Saves this part and keeps the trip open." : `Saves this part. The ${km(leftM)} km left waits on Home.`} />
  );

  return (
    <>
      <div ref={topEl} class={paused ? "ride-instruction ride-paused" : "ride-instruction"}>
        {paused ? (
          <>
            <Pause size={44} />
            <div class="stack-2">
              <div class="ride-dist">Paused</div>
              <div class="ride-text">{moved ? "You're moving, but nothing is recorded" : `${span((now - (r.pausedAt ?? now)) / 1000)} · not recording`}</div>
            </div>
          </>
        ) : (
          <>
            <Turn type={atStop ? (lastLeg ? "arrive" : "park") : next?.type ?? "continue"} size={48} />
            <div class="stack-2">
              <div class="ride-dist">{atStop ? "Here" : toNext >= 1000 ? `${km(toNext)} km` : `${Math.round(toNext / 10) * 10} m`}</div>
              <div class="ride-text">{atStop ? (lastLeg ? "You've arrived: park and end your ride" : `Park at ${parkAt || "this spot"}`) : next?.text ?? "Follow the route"}</div>
            </div>
          </>
        )}
      </div>

      <div class="ride-side">
        <button class="icon-btn raised" aria-label={muted ? "Unmute voice" : "Mute voice"} onClick={() => setMuted(!muted)}>
          {muted ? <Muted /> : <Speaker />}
        </button>
        <Compass always pressed={rideView.value === "heading"}
          label={rideView.value === "heading" ? "Map turns with you: tap for north up" : "Tap to turn the map with you"}
          onClick={() => {
            requestCompass();
            rideView.value = rideView.value === "heading" ? "north" : "heading";
            map?.camera.setMode(rideView.value);
          }} />
      </div>

      <div class="ride-notices">
        {notice && (
          <div class={notice.warn ? "ride-notice warn" : "ride-notice"} role="status">
            <span>{notice.text}</span>
            {(failed || undoOn || (offRoute && !planning)) && (
              <div class="row gap-8">
                {undoOn && <button class="btn secondary" onClick={tap(undoNewLeg)}>Undo</button>}
                {failed && <button class="btn secondary" onClick={tap(() => replan(failed))}>Try again</button>}
                {!failed && !undoOn && offRoute && <button class="btn secondary" onClick={tap(() => replan({ why: "off" }))}>Re-route now</button>}
              </div>
            )}
          </div>
        )}
        {compassState.value === "needs-tap" && !notice && !paused && (
          <button class="btn raised" onClick={() => requestCompass()}>Tap to turn the map with you</button>
        )}
      </div>

      {away && (
        <button class="btn raised ride-recentre" onClick={() => {
          requestCompass();
          map?.recentre();
        }}>Re-centre</button>
      )}

      <div ref={bottomEl} class="ride-bottom">
        <div class="ride-card raised-card">
          {atStop && !lastLeg ? (
            <div class="stack-8">
              <strong class="ride-ask">Park, scan the QR code and end ride {legNo} in {op}</strong>
              <span class="ride-sub">Then unlock again: leg {legNo + 1} is {km(route.legs[r.legIndex + 1].distanceM)} km, about {Math.round(route.legs[r.legIndex + 1].timeS / 60)} min.</span>
              <button class="btn primary tall" onClick={tap(startLeg)}>I've unlocked: start leg {legNo + 1}</button>
            </div>
          ) : (
            <>
              <div class="ride-clock">
                <span class={freeLeft !== null && freeLeft < 300 ? "timer warn-text" : "timer"}>{span(freeLeft === null ? legElapsedS(r, now) : Math.abs(freeLeft))}</span>
                <span class="ride-sub">{freeLeft === null ? "this leg" : freeLeft < 0 ? "over free time" : `free of ${freeMin} min`}</span>
                <span class="ride-legno">Leg {legNo} of {legsTotal}</span>
              </div>
              {rental && <div class="progress"><div class={(freeLeft ?? 0) < 300 ? "low" : ""} style={{ width: `${Math.max(0, Math.min(100, (100 * (freeLeft ?? 0)) / capS))}%` }} /></div>}
              {paused ? (rental && (
                <div class="ride-still"><b>Still counting</b> unless you've ended the rental.</div>
              )) : (
                <button class="ride-park" onClick={tap(openSpots)} aria-label={`${lastLeg ? "Finish" : "Park"} in ${dist(toPark)}. Choose another parking spot`}>
                  <span class="p-badge lg">P</span>
                  <span class="txt"><b>{lastLeg ? "Finish" : "Park"} in {dist(toPark)}</b><span>{[spare, parkAt].filter(Boolean).join(" · ")}</span></span>
                  <span class="go">Change</span>
                </button>
              )}
            </>
          )}
          {paused ? (
            <div class="ride-stats">
              <div><span>{km(riddenM)}</span><small>km ridden</small></div>
              <div><span>{duration(rideTimeS(r, now))}</span><small>ride time</small></div>
              <div><span>{km(leftM)}</span><small>km to go</small></div>
            </div>
          ) : (
            <div class="ride-stats">
              <div><span>{speed ? speed.toFixed(1) : "–"}</span><small>km/h</small></div>
              <div><span>{km(Math.max(0, route.distanceM - progress))}</span><small>km to go</small></div>
              <div><span>{timeOfDay(new Date(now + remainingS * 1000))}</span><small>arrive</small></div>
            </div>
          )}
        </div>

        <div class="ride-tiles">
          {paused ? <button class="ride-tile primary wide" onClick={tap(() => askResume())}><Play size={24} />Resume</button> : (
            <>
              <button class={atStop ? "ride-tile" : "ride-tile primary"} onClick={tap(() => setSheet({ k: "leg" }))}><Restart size={24} />New leg</button>
              <button class="ride-tile" onClick={tap(pause)}><Pause size={24} />Pause</button>
            </>
          )}
          <button class="ride-tile" aria-label="Bail out to the MRT" onClick={tap(showBailout)}><Train size={24} />Bail out</button>
          <button class={arrived && !paused ? "ride-tile primary" : "ride-tile dark"} onClick={tap(() => setSheet({ k: "stop" }))}>{arrived ? <Check size={24} /> : <Stop size={24} />}{arrived ? "End ride" : "Stop"}</button>
        </div>
      </div>

      {spots !== null && (
        <div ref={spotsEl} class="ride-spots raised-card" role="dialog" aria-label="Another parking spot">
          <div class="row between">
            <h3>Park somewhere else</h3>
            <button class="icon-btn soft" aria-label="Close" onClick={() => { lastTap.current = Date.now(); setSpots(null); }}><Close size={22} /></button>
          </div>
          {spots === "looking" ? <p class="ride-sub">Looking for legal parking</p>
            : !spots.length ? <p class="ride-sub">No legal parking close by or just ahead. Look again a little further on.</p>
            : (
              <ul>
                {spots.map((s, i) => (
                  <li key={s.ll.join()}>
                    <button onClick={tap(() => pickSpot(s))}>
                      <span class="spot-no">{i + 1}</span>
                      <span class="txt"><b>{s.near}</b><span>{s.minutes} min · {dist(s.distanceM)} · {s.kind}</span></span>
                      {rental && <span class={s.fits ? "fit" : "fit over"}>{s.fits ? "In time" : "Over free time"}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          {r.spot && <button class="btn secondary" onClick={tap(dropSpot)}>Let Kayuh choose</button>}
        </div>
      )}

      {sheet?.k === "leg" && (
        <RideSheet key="leg" title={`Start leg ${legNo + 1} here?`} onClose={closeSheet}
          text={rental ? `End the rental and unlock again first. Your ${freeMin} free minutes start again.` : "The leg timer starts again."}>
          <button class="btn primary tall" onClick={tap(startLeg)}>Start leg {legNo + 1}</button>
          <button class="btn tertiary" onClick={closeSheet}>Cancel</button>
        </RideSheet>
      )}

      {sheet?.k === "mrt" && (
        <RideSheet key="mrt" title={/mrt|lrt/i.test(sheet.mrt.n ?? "") ? sheet.mrt.n! : `${sheet.mrt.n ?? "Nearest"} MRT`} onClose={closeSheet}
          text={`${dist(sheet.dist)} away. Kayuh takes you to legal parking near the station. You can still finish the trip later.`}>
          <button class="btn primary tall" onClick={tap(() => goToMrt(sheet.mrt))}>Go to MRT</button>
          <button class="btn tertiary" onClick={closeSheet}>{paused ? "Stay paused" : "Keep riding"}</button>
        </RideSheet>
      )}

      {sheet?.k === "resume" && (
        <RideSheet key="resume" title="Same rental or a new one?" onClose={closeSheet}>
          <Choice title="Same rental" text={`I didn't end it. ${rentalLeft}`} onClick={() => resume(true, sheet.then)} />
          <Choice title="New rental" text={`I ended it and unlocked again. ${freeMin} free minutes from now.`} onClick={() => resume(false, sheet.then)} />
          <button class="btn tertiary" onClick={closeSheet}>{stale.current ? "Back" : "Stay paused"}</button>
        </RideSheet>
      )}

      {sheet?.k === "stop" && (
        <RideSheet key="stop" title="Stop here?" onClose={busy.current ? undefined : closeSheet}>
          {arrived && !r.kept ? [endChoice(true), laterChoice(false)] : [laterChoice(true), endChoice(false)]}
          <button class="btn tertiary" disabled={busy.current} onClick={closeSheet}>{busy.current ? "Saving…" : paused ? "Stay paused" : "Keep riding"}</button>
        </RideSheet>
      )}

      {sheet?.k === "open" && (
        <RideSheet key="open" title="This ride is still open" text={`${r.name}. Last ridden ${lastRidden(r.savedAt)}, ${km(riddenM)} km so far.`}>
          <Choice title="Continue" primary disabled={busy.current} text={`Carry on now. ${km(leftM)} km to go.`} onClick={() => askResume()} />
          <Choice title="Finish later" disabled={busy.current} text={`Saves this part. The ${km(leftM)} km left waits on Home.`} onClick={() => finish(true)} />
          <Choice title="End ride" disabled={busy.current} text="Saves the ride as it was. The rest is dropped." onClick={() => finish(false)} />
        </RideSheet>
      )}

      {sheet?.k === "full" && (
        <RideSheet key="full" title="This phone is out of space" onClose={closeSheet}
          text={sheet.ride ? "Your ride is still open. Send it to Kayuh now, or free some space and try again." : "Your ride is still open. Free some space and try again, or end the ride instead."}>
          {sheet.ride && <button class="btn primary tall" disabled={busy.current} onClick={() => sendNow(sheet.ride!)}>{busy.current ? "Sending…" : "Send it now"}</button>}
          <button class="btn secondary tall" disabled={busy.current} onClick={sheet.retry}>Try again</button>
          <button class="btn tertiary" disabled={busy.current} onClick={closeSheet}>Back to the ride</button>
        </RideSheet>
      )}

      {sheet?.k === "trips" && (
        <RideSheet key="trips" title="Too many unfinished trips" text="Remove one to keep this one. Your ride is still open." onClose={closeSheet}>
          <ul class="trip-list">
            {listTrips().map((t) => (
              <li key={t.id}>
                <span class="txt"><b>{t.name}</b><span>{km(t.leftM)} km left</span></span>
                <button class="icon-btn soft" aria-label={`Remove ${t.name}`} disabled={busy.current} onClick={() => removeTrip(t.id, t.name)}><Trash size={20} /></button>
              </li>
            ))}
          </ul>
          <button class="btn tertiary" onClick={closeSheet}>Back to the ride</button>
        </RideSheet>
      )}

      {sheet?.k === "done" && (
        <RideSheet key={`done-${sheet.status}`}
          title={sheet.status === "saving" ? "Saving your ride…" : sheet.status === "saved" ? "Saved. See you next time" : "Kept on this phone"}
          text={<>
            {sheet.status === "kept" && <p>Kayuh can't be reached right now. The ride will save itself when you're back online.</p>}
            {sheet.later && <p>The {km(sheet.leftM)} km left is on Home. Tap Continue there when you're ready.</p>}
          </>}>
          {sheet.status !== "saving" && <button class="btn primary tall" onClick={() => (screen.value = "home")}>Done</button>}
          {sheet.status === "kept" && <button class="btn secondary tall" onClick={() => send(sheet, true)}>Try again</button>}
        </RideSheet>
      )}
    </>
  );
}
