/** Unfinished trips, kept on this phone: what's left of a ride that was stopped, to carry on another day. */
import { haversine, type LonLat, type PlanRequest, type Prefs, type RouteResult } from "@kayuh/router";
import type { ActiveRide } from "./activeRide.ts";
import { rideEndAt } from "./activeRide.ts";
import { planLeftM } from "./rideLegs.ts";
import { leftToRide, type RideSection } from "./rideSections.ts";
import { finishRide, rideRecord, type QueuedRide } from "./rideSave.ts";
import type { TrackRecorder } from "./track.ts";

export const KEY = "kayuh.trips";
export const MAX_TRIPS = 20;
const VERSION = 1;
/** Further than this from where the trip stopped is worth saying. */
const FAR_M = 1000;
const THERE_M = 150;

export interface Trip {
  id: string;
  name: string;
  /** Stops not reached yet, then the destination. */
  stops: { ll: LonLat; name: string | null }[];
  sections: RideSection[];
  prefs: Prefs;
  capMinutes: number | null;
  routeId: string | null;
  profile: RouteResult["profile"];
  /** Parts ridden so far. */
  part: number;
  doneM: number;
  /** What the plan had left when it stopped. */
  leftM: number;
  /** Where it stopped. */
  from: LonLat;
  createdAt: number;
  updatedAt: number;
}

const isLL = (v: unknown): v is LonLat => Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(x));

function isTrip(t: any): t is Trip {
  return !!t && typeof t.id === "string" && typeof t.name === "string" && isLL(t.from)
    && Array.isArray(t.stops) && t.stops.length > 0 && t.stops.every((s: any) => isLL(s?.ll))
    && Array.isArray(t.sections) && t.sections.every((s: any) => Number.isInteger(s?.after) && Array.isArray(s.line) && s.line.length > 1 && s.line.every(isLL))
    && Number.isFinite(t.part) && Number.isFinite(t.doneM) && Number.isFinite(t.leftM) && Number.isFinite(t.updatedAt)
    && !!t.prefs && Number.isFinite(t.prefs.speedKmh) && (t.capMinutes === null || Number.isFinite(t.capMinutes));
}

/** Most recently ridden first. Damaged entries are left out. */
export function listTrips(): Trip[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v?.v !== VERSION || !Array.isArray(v.trips)) return [];
    return (v.trips as unknown[]).filter(isTrip).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TRIPS);
  } catch {
    return [];
  }
}

function write(trips: Trip[]): boolean {
  try {
    const old = localStorage.getItem(KEY);
    // Never write over something unreadable without keeping it.
    if (old !== null && !readable(old)) localStorage.setItem(`${KEY}.damaged`, old);
    localStorage.setItem(KEY, JSON.stringify({ v: VERSION, trips }));
    return true;
  } catch {
    return false;
  }
}

function readable(raw: string): boolean {
  try {
    const v = JSON.parse(raw);
    return v?.v === VERSION && Array.isArray(v.trips) && v.trips.every(isTrip);
  } catch {
    return false;
  }
}

export const deleteTrip = (id: string) => write(listTrips().filter((t) => t.id !== id));

/** What would be kept of a ride stopped now at `here`. */
export function tripFromRide(r: Omit<ActiveRide, "savedAt">, here: LonLat, prefs: Prefs, now: number, riddenM: number): Trip {
  const { route } = r;
  const idx = r.idx ?? 0;
  const left = r.kept ?? leftToRide({ coords: route.coords, idx, here, targets: r.targets, sections: r.sections ?? [] });
  const old = listTrips().find((t) => t.id === r.tripId);
  const name = (ll: LonLat) => r.stopNames?.find((s) => haversine(...s.ll, ...ll) < 50)?.name ?? null;
  return {
    id: r.tripId ?? crypto.randomUUID(), name: r.name,
    stops: left.targets.map((ll) => ({ ll, name: name(ll) })), sections: left.sections,
    prefs, capMinutes: r.capMinutes, routeId: r.routeId, profile: route.profile,
    part: r.part ?? 1, doneM: Math.round((r.priorDoneM ?? 0) + riddenM),
    leftM: Math.round(planLeftM(r)),
    from: here, createdAt: old?.createdAt ?? now, updatedAt: now,
  };
}

/** Add or replace. "full": there are already MAX_TRIPS others, so one has to be deleted first. */
export function saveTrip(trip: Trip): "saved" | "full" | "storage" {
  const others = listTrips().filter((t) => t.id !== trip.id);
  if (others.length >= MAX_TRIPS) return "full";
  return write([trip, ...others]) ? "saved" : "storage";
}

/**
 * Stop now, carry on another day: keeps the rest as a trip, queues what was ridden as its own ride
 * ("..., part 1") and ends the active ride. On "full" or "storage" nothing is ended or lost.
 */
export function finishLater(
  r: ActiveRide, rec: TrackRecorder, here: LonLat, prefs: Prefs, opts: { now: number; name?: string; paceFactor?: number; sim?: boolean },
): { trip: Trip; queued: QueuedRide } | { error: "full" | "storage" } {
  const endAt = rideEndAt(r, opts.now);
  const ride = rideRecord(r, rec, {
    name: `${(opts.name ?? r.name).slice(0, 70)}, part ${r.part ?? 1}`, endAt, paceFactor: opts.paceFactor, sim: opts.sim,
  });
  const before = listTrips().find((t) => t.id === r.tripId);
  const trip = tripFromRide(r, here, prefs, opts.now, ride.distanceM);
  const kept = saveTrip(trip);
  if (kept !== "saved") return { error: kept };
  const done = finishRide(ride, r, opts.now);
  if (done.queued) return { trip, queued: done.queued };
  if (before) saveTrip(before);
  else deleteTrip(trip.id);
  return { error: "storage" };
}

export interface Continuation {
  trip: Trip;
  /** Null when the rider is already at the destination with nothing else to ride. */
  request: PlanRequest | null;
  stops: Trip["stops"];
  /** Metres in a straight line from where the trip stopped. */
  awayM: number;
  far: boolean;
  destinationOnly: boolean;
}

/** Plan the rest from where the rider is now. Stops they're standing at are dropped. */
export function continueTrip(trip: Trip, here: LonLat): Continuation {
  const last = trip.stops.length - 1;
  const keep = trip.stops.map((s, i) => i === last || haversine(...here, ...s.ll) > THERE_M);
  const stops = trip.stops.filter((_, i) => keep[i]);
  const sections = trip.sections.map((s) => ({ ...s, after: keep.slice(0, s.after).filter(Boolean).length }));
  const destinationOnly = stops.length === 1 && !sections.length;
  const there = destinationOnly && haversine(...here, ...stops[0].ll) <= THERE_M;
  const awayM = Math.round(haversine(...here, ...trip.from));
  return {
    trip: { ...trip, stops, sections }, stops, awayM, far: awayM > FAR_M, destinationOnly,
    request: there ? null : {
      points: [here, ...stops.map((s) => s.ll)], prefs: trip.prefs, capMinutes: trip.capMinutes,
      ...(sections.length ? { along: sections.map(({ after, line }) => ({ after, line })) } : {}),
    },
  };
}

/** The ride for the next part, following one of the routes planned from `continueTrip`. The trip stays until it ends. */
export function nextPartRide(c: Continuation, route: RouteResult, now: number): Omit<ActiveRide, "savedAt"> {
  const { trip } = c;
  return {
    route, name: trip.name, routeId: trip.routeId, capMinutes: trip.capMinutes, startedAt: now, legIndex: 0, legStart: now, legsDone: 0,
    targets: trip.stops.map((s) => s.ll), sections: trip.sections, idx: 0, track: null,
    stopNames: trip.stops.flatMap((s) => (s.name ? [{ ll: s.ll, name: s.name }] : [])),
    sPerM: route.timeS / Math.max(1, route.distanceM), tripId: trip.id, part: trip.part + 1, priorDoneM: trip.doneM,
  };
}
