/**
 * The ride in progress, kept in local storage so it survives the app being closed or reloaded.
 *
 * Starting a ride also reloads the page when anything was typed since the app opened. On iPhone,
 * "Shake to Undo" offers to undo the last typing whenever the phone is shaken, and a bike shakes
 * it constantly. Typing history belongs to the page, so a reload is the only way to clear it.
 */
import type { LonLat, RouteResult } from "@kayuh/router";
import type { RideSection } from "./rideSections.ts";
import type { TrackJson } from "./track.ts";

const KEY = "kayuh.activeRide";
/** A ride left open longer than this is "still open": the screen asks what to do with it. */
const STALE_MS = 14 * 3600_000;

export interface ActiveRide {
  route: RouteResult;
  name: string;
  routeId: string | null;
  /** Free minutes per ride for this ride (null = own bike), the group's strictest if it's a group ride. */
  capMinutes: number | null;
  startedAt: number;
  legIndex: number;
  legStart: number;
  /** Legs ridden before the last re-route, so leg numbers keep counting up. */
  legsDone: number;
  /** Where the ride still has to go: unvisited stops, then the destination. */
  targets: LonLat[];
  /** Park connector sections not finished yet, placed among the targets. Missing on rides started before there were any. */
  sections?: RideSection[];
  /** How far along route.coords the ride has got. */
  idx?: number;
  track: TrackJson | null;
  savedAt: number;
  // Everything below is missing on rides started before it existed.
  /** Time spent in finished pauses, ms. */
  pausedMs?: number;
  /** When the current pause began (null or missing: riding). */
  pausedAt?: number | null;
  /** The next recorded sample follows a pause (see TrackRecorder.gap). */
  gapPending?: boolean;
  /** A parking spot the rider chose, still ahead. */
  spot?: LonLat | null;
  /** Names of places the ride goes to, where known. */
  stopNames?: { ll: LonLat; name: string }[];
  /** The model's seconds per metre for the plan the ride started with (pace learning). */
  sPerM?: number;
  /** The unfinished trip this ride continues, which part of it this is, and metres ridden in earlier parts. */
  tripId?: string;
  part?: number;
  priorDoneM?: number;
  /** What was left of the plan when the rider turned off to the MRT, so "Finish later" still keeps it. */
  kept?: { targets: LonLat[]; sections: RideSection[]; leftM: number };
}

export function loadActiveRide(): ActiveRide | null {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) ?? "null") as ActiveRide | null;
    if (!a || typeof a.startedAt !== "number" || !a.route?.coords?.length) return null;
    return a;
  } catch {
    return null;
  }
}

/** Left open so long that the screen should ask: continue, finish later, or save. */
export const isStillOpen = (a: Pick<ActiveRide, "savedAt">, now = Date.now()) => now - a.savedAt > STALE_MS;

/** When the riding stopped, for saving a ride: now, or for one left open, when it was last saved. */
export const rideEndAt = (a: Pick<ActiveRide, "savedAt">, now = Date.now()) => (isStillOpen(a, now) ? a.savedAt : now);

export function saveActiveRide(a: Omit<ActiveRide, "savedAt">) {
  try {
    // The graph steps are only needed for planning, and they're most of the size.
    localStorage.setItem(KEY, JSON.stringify({ ...a, route: { ...a.route, steps: [] }, savedAt: Date.now() }));
  } catch { /* storage full or unavailable: the ride still works, it just won't survive a restart */ }
}

export function clearActiveRide() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

let typed = false;
if (typeof document !== "undefined") document.addEventListener("input", (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) typed = true;
}, true);

/** True when a reload is needed to clear iPhone's shake-to-undo history before riding. */
export const needsUndoReset = () => typed && /iPhone|iPad|iPod/.test(navigator.userAgent);
