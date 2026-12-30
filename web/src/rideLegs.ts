/**
 * Rental legs during a ride: start a new one anywhere, pause and resume, pick another parking spot.
 * Plain functions over ActiveRide: each returns a new one and leaves saving it to the caller.
 */
import { haversine, parkingName, type LonLat, type PlanRequest, type Poi, type Prefs, type RouteResult } from "@kayuh/router";
import type { ActiveRide } from "./activeRide.ts";
import { leftToRide, type RideSection } from "./rideSections.ts";
import { TrackRecorder } from "./track.ts";

type Ride = Omit<ActiveRide, "savedAt"> & { savedAt?: number };

/** Within this of a leg's end, the rider has got there. */
const AT_PARKING_M = 30;

export const legNumber = (r: Ride) => r.legsDone + r.legIndex + 1;

/** Seconds on the current leg. A rental keeps counting while the ride is paused; your own bike doesn't. */
export function legElapsedS(r: Ride, now: number): number {
  const until = r.capMinutes === null && r.pausedAt != null ? r.pausedAt : now;
  return Math.max(0, (until - r.legStart) / 1000);
}

/** Free seconds left on this rental (negative when over), or null for your own bike. */
export const freeLeftS = (r: Ride, now: number) => (r.capMinutes === null ? null : r.capMinutes * 60 - legElapsedS(r, now));

/** The ride clock: seconds since the start with the pauses taken out. */
export function rideTimeS(r: Ride, now: number): number {
  const paused = (r.pausedMs ?? 0) + (r.pausedAt != null ? Math.max(0, now - r.pausedAt) : 0);
  return Math.max(0, (now - r.startedAt - paused) / 1000);
}

// ------------------------------------------------------------------ recording

/** The recorder for a ride, as it was left. */
export function recorderFor(r: Ride): TrackRecorder {
  const rec = new TrackRecorder(r.startedAt, r.track);
  if (r.gapPending) rec.gap();
  return rec;
}

/** The ride with what the recorder holds, ready to be saved. */
export const withTrack = <T extends Ride>(r: T, rec: TrackRecorder): T => ({ ...r, track: rec.toJSON(), gapPending: rec.pendingGap });

// ------------------------------------------------------------------ a new leg

export interface LegUndo {
  before: Pick<Ride, "route" | "targets" | "sections" | "idx" | "legIndex" | "legStart" | "legsDone" | "spot">;
  legStarts: number[];
}

/**
 * The rider has parked (at the planned parking or anywhere else) and unlocked again: the free minutes start
 * afresh and the leg number goes up. Works without a route or a connection; the current route stays, aimed
 * at the next parking still ahead. Plan the rest with `restRequest` afterwards.
 */
export function restartLeg<T extends Ride>(r: T, now: number, rec?: TrackRecorder): { ride: T; undo: LegUndo } {
  const undo: LegUndo = {
    before: {
      route: r.route, targets: r.targets, sections: r.sections, idx: r.idx,
      legIndex: r.legIndex, legStart: r.legStart, legsDone: r.legsDone, spot: r.spot,
    },
    legStarts: [...(rec?.legStarts ?? [0])],
  };
  rec?.newLeg();
  const { legs, cumM } = r.route;
  const at = cumM[Math.min(r.idx ?? 0, cumM.length - 1)];
  const ahead = legs.findIndex((l) => cumM[l.endIndex] > at + AT_PARKING_M);
  const legIndex = ahead < 0 ? legs.length - 1 : ahead;
  // A chosen spot stays only when this was a planned stop on the way to it.
  const planned = at > 0 && legs.some((l) => Math.abs(cumM[l.endIndex] - at) <= AT_PARKING_M);
  const spot = planned && r.spot && legs.slice(legIndex).some((l) => haversine(l.to.lon, l.to.lat, ...r.spot!) < 50) ? r.spot : null;
  return { ride: { ...r, legIndex, legsDone: legNumber(r) - legIndex, legStart: now, spot }, undo };
}

/** Put back the leg, timer, route, stops and sections as they were before `restartLeg`. */
export function undoLeg<T extends Ride>(r: T, undo: LegUndo, rec?: TrackRecorder): T {
  if (rec) rec.legStarts = [...undo.legStarts];
  const b = undo.before;
  // Still on the same line: keep how far along it the rider has got since.
  return { ...r, ...b, idx: b.route === r.route ? Math.max(b.idx ?? 0, r.idx ?? 0) : b.idx };
}

// ------------------------------------------------------------------ planning the rest

export interface RestPlan {
  request: PlanRequest;
  targets: LonLat[];
  sections: RideSection[];
  spot: LonLat | null;
  /** The leg this was planned for: a route that arrives after it changed is ignored. */
  legStart: number;
}

/**
 * The request for the rest of the ride from `here`: stops not reached yet and unridden parts of sections,
 * with the free minutes this leg has left. `spot` (or one chosen earlier) is parked at on the way.
 * `to` replaces the rest of the ride (bail out to the MRT).
 */
export function restRequest(r: Ride, here: LonLat, now: number, prefs: Prefs, opts: { spot?: LonLat; to?: LonLat[] } = {}): RestPlan {
  const { targets, sections } = opts.to ? { targets: opts.to, sections: [] as RideSection[] }
    : leftToRide({ coords: r.route.coords, idx: r.idx ?? 0, here, targets: r.targets, sections: r.sections ?? [] });
  const wanted = opts.to ? null : opts.spot ?? r.spot ?? null;
  // Standing at an earlier choice: it's done with.
  const spot = wanted && (opts.spot || haversine(...here, ...wanted) > AT_PARKING_M) ? wanted : null;
  const along = sections.map(({ after, line }) => ({ after: spot ? after + 1 : after, line }));
  return {
    targets, sections, spot, legStart: r.legStart,
    request: {
      points: [here, ...(spot ? [spot] : []), ...targets], prefs, capMinutes: r.capMinutes,
      onBike: { usedS: r.capMinutes === null ? 0 : legElapsedS(r, now) },
      ...(along.length ? { along } : {}), ...(spot ? { parkAt: 1 } : {}),
    },
  };
}

/** The ride following the new route, or null when there is none or the leg has changed since it was asked for. */
export function applyRoute<T extends Ride>(r: T, routes: RouteResult[], plan: RestPlan): T | null {
  const route = routes.find((x) => x.profile === r.route.profile) ?? routes[0];
  if (!route || plan.legStart !== r.legStart) return null;
  // The leg you're on carries on as the new route's first leg.
  return { ...r, route, targets: plan.targets, sections: plan.sections, spot: plan.spot, legsDone: legNumber(r) - 1, legIndex: 0, idx: 0 };
}

/** Before heading somewhere else instead (the MRT): remember what's left of the plan. The first time counts. */
export function setAside<T extends Ride>(r: T, here: LonLat): T {
  if (r.kept) return r;
  const { coords, cumM, distanceM } = r.route;
  const idx = r.idx ?? 0;
  const left = leftToRide({ coords, idx, here, targets: r.targets, sections: r.sections ?? [] });
  return { ...r, kept: { ...left, leftM: Math.max(0, distanceM - (cumM[idx] ?? 0)) } };
}

/** Metres of the plan not ridden yet (after turning off to the MRT: of the plan that was put aside). */
export const planLeftM = (r: Ride) => r.kept?.leftM ?? Math.max(0, r.route.distanceM - (r.route.cumM[r.idx ?? 0] ?? 0));

// ------------------------------------------------------------------ pause

export function pauseRide<T extends Ride>(r: T, now: number): T {
  return r.pausedAt != null ? r : { ...r, pausedAt: now };
}

/**
 * Ride again. `sameRental`: the rental was not ended, so the pause counts against its free minutes
 * (your own bike: the leg timer just carries on). Otherwise a new leg starts, and `undo` takes that back.
 */
export function resumeRide<T extends Ride>(r: T, now: number, sameRental: boolean, rec?: TrackRecorder): { ride: T; undo: LegUndo | null } {
  if (r.pausedAt == null) return { ride: r, undo: null };
  const ms = Math.max(0, now - r.pausedAt);
  rec?.gap();
  const ride: T = {
    ...r, pausedAt: null, pausedMs: (r.pausedMs ?? 0) + ms, gapPending: true,
    legStart: sameRental && r.capMinutes === null ? r.legStart + ms : r.legStart,
  };
  return sameRental ? { ride, undo: null } : restartLeg(ride, now, rec);
}

/** Carry on with a ride left open: the time away is a pause from when it was last saved. */
export function reopenRide(r: ActiveRide, now: number, sameRental: boolean, rec?: TrackRecorder): { ride: ActiveRide; undo: LegUndo | null } {
  return resumeRide(pauseRide(r, r.savedAt), now, sameRental, rec);
}

// ------------------------------------------------------------------ another parking spot

export interface ParkingSpot {
  ll: LonLat;
  name: string;
  /** Riding distance from here, estimated (along the route where the spot is beside it). */
  distanceM: number;
  minutes: number;
  /** Whether it can be reached in the free time left; true for your own bike. */
  fits: boolean;
  /** Straight-line distance from the spot to the rest of the route. */
  offRouteM: number;
}

const NEARBY_M = 600;
const BESIDE_M = 150;
const AHEAD_M = 6000;
const DETOUR = 1.3; // riding distance over straight-line distance

/** Legal parking near the rider or beside the route ahead: the handiest, now and further on; those that fit the free minutes first, nearest first. */
export function rankParking(pois: Poi[], opts: { here: LonLat; route: Pick<RouteResult, "coords" | "cumM">; idx: number; freeLeftS: number | null; speedKmh: number; limit?: number }): ParkingSpot[] {
  const { here, route, idx, speedKmh } = opts;
  const k = 111_195, cos = Math.cos((here[1] * Math.PI) / 180);
  const xy = ([lon, lat]: LonLat): [number, number] => [(lon - here[0]) * k * cos, (lat - here[1]) * k];
  const line = route.coords.slice(idx).map(xy);
  const from = route.cumM[idx] ?? 0;

  /** How far off the remaining route a point is, and how far along it the first closest pass is. */
  const beside = ([x, y]: [number, number]) => {
    let off = Infinity, along = 0;
    for (let i = 0; i < line.length; i++) {
      const [ax, ay] = line[i], [bx, by] = line[Math.min(i + 1, line.length - 1)];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
      if (d < off - 15) along = (route.cumM[idx + i] ?? from) - from + t * Math.hypot(dx, dy);
      off = Math.min(off, d);
    }
    return { off, along };
  };

  const reachM = AHEAD_M * cos; // generous box, so the line is only searched for parking that could count
  let xs = [0, 0], ys = [0, 0];
  for (const [x, y] of line) {
    if (Math.hypot(x, y) > reachM) continue;
    xs = [Math.min(xs[0], x), Math.max(xs[1], x)];
    ys = [Math.min(ys[0], y), Math.max(ys[1], y)];
  }
  const out: (ParkingSpot & { score: number })[] = [];
  for (const p of pois) {
    if (p.k !== "parking") continue;
    const at = xy([p.lon, p.lat]);
    if (at[0] < xs[0] - NEARBY_M || at[0] > xs[1] + NEARBY_M || at[1] < ys[0] - NEARBY_M || at[1] > ys[1] + NEARBY_M) continue;
    const straight = haversine(...here, p.lon, p.lat);
    const { off, along } = beside(at);
    const ahead = off <= BESIDE_M && along <= AHEAD_M;
    if (straight > NEARBY_M && !ahead) continue;
    const distanceM = Math.round(ahead ? Math.max(straight, along + off * DETOUR) : straight * DETOUR);
    const s = distanceM / (speedKmh / 3.6);
    out.push({
      ll: [p.lon, p.lat], name: parkingName(p), distanceM, minutes: Math.max(1, Math.round(s / 60)),
      fits: opts.freeLeftS === null || s <= opts.freeLeftS, offRouteM: Math.round(off), score: distanceM + 3 * off,
    });
  }
  out.sort((a, b) => Number(b.fits) - Number(a.fits) || a.score - b.score);
  // Housing estates have a rack every 50 m. First spread the choices out, each about twice as far as the one before
  // (now, in a bit, further on), then fill up with others. Racks side by side are one choice.
  const picked: typeof out = [];
  for (const spread of [true, false]) {
    for (const s of out) {
      if (picked.length === (opts.limit ?? 6)) break;
      if (picked.some((o) => haversine(...o.ll, ...s.ll) < 60 || (spread && Math.abs(s.distanceM - o.distanceM) < Math.max(100, s.distanceM * 0.4)))) continue;
      picked.push(s);
    }
  }
  return picked.sort((a, b) => Number(b.fits) - Number(a.fits) || a.distanceM - b.distanceM).map(({ score: _, ...s }) => s);
}
