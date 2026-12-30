/**
 * Finished rides are written to the phone before they are sent, and removed only once the server has them.
 *
 * The server has no idempotency key: if a reply is lost, the ride may or may not be saved. So before sending
 * one again, the ride list is checked for the same start time and distance, and nothing is sent if the list
 * can't be read.
 */
import type { ActiveRide } from "./activeRide.ts";
import { clearActiveRide, saveActiveRide } from "./activeRide.ts";
import { api } from "./api.ts";
import { rideTimeS } from "./rideLegs.ts";
import { analyse, summary, type TrackRecorder } from "./track.ts";
import { encodePolyline } from "./util.ts";

export const KEY = "kayuh.unsavedRides";

export type NewRide = Parameters<typeof api.logRide>[0];

export interface QueuedRide {
  id: string;
  ride: NewRide;
  queuedAt: number;
  /** It has been sent at least once, so the server may have it. */
  tried: boolean;
  /** Why the last attempt failed. */
  error: string | null;
  /** The server refused the ride itself: only a retry by hand tries again. */
  refused: boolean;
}

export interface RideServer {
  logRide(r: NewRide): Promise<{ id?: string }>;
  rides(): Promise<{ id: string; riddenAt: string; distanceM: number }[]>;
}

/** What a finished ride is saved as. `endAt` is when the riding stopped (see rideEndAt); `sim` for ?sim= rides. */
export function rideRecord(r: Omit<ActiveRide, "savedAt">, rec: TrackRecorder, opts: { name: string; endAt: number; paceFactor?: number; sim?: boolean }): NewRide {
  const { route } = r;
  const idx = r.idx ?? 0;
  const s = rec.samples;
  const a = s.length >= 2 ? analyse(s, rec.legStarts) : null;
  const gps = a && !opts.sim ? a : null;
  const distanceM = Math.round((opts.sim ? null : a?.distanceM) ?? route.cumM[idx] ?? 0);
  // What you actually rode, path type by path type (off-route stretches shared out like the rest).
  let tierM = route.tierM.map(Math.round);
  if (gps) {
    const known = [0, 0, 0, 0, 0, 0];
    for (let i = 1; i < s.length; i++) if (s[i].tier >= 0) known[s[i].tier] += gps.cumM[i] - gps.cumM[i - 1];
    const sum = known.reduce((x, y) => x + y, 0);
    if (sum > 0) tierM = known.map((m) => Math.round((m / sum) * distanceM));
  }
  const step = Math.max(1, Math.ceil(s.length / 1500));
  const ridden = route.coords.slice(0, idx + 1);
  const line = gps ? s.filter((_, i) => i % step === 0 || i === s.length - 1).map((x) => x.ll) : ridden.length > 1 ? ridden : route.coords;
  const sPerM = r.sPerM ?? route.timeS / Math.max(1, route.distanceM);
  return {
    name: opts.name.slice(0, 80), routeId: r.routeId, riddenAt: new Date(r.startedAt).toISOString(),
    distanceM: Math.min(500_000, distanceM), timeS: Math.min(100_000, Math.round(rideTimeS(r, opts.endAt))), tierM,
    polyline: encodePolyline(line),
    // A GPS-followed ride teaches Kayuh your pace; a simulated one doesn't.
    source: opts.sim ? "planned" : "recorded",
    predictedS: Math.min(100_000, Math.round((sPerM * distanceM) / (opts.paceFactor ?? 1))),
    track: rec.toJSON(), stats: a ? summary(a) : null,
  };
}

/** Rides still waiting, oldest first. Damaged entries are left out. */
export function queuedRides(): QueuedRide[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is QueuedRide => !!x && typeof x.id === "string" && typeof x.ride?.riddenAt === "string") : [];
  } catch {
    return [];
  }
}

function write(list: QueuedRide[]): boolean {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}

const update = (id: string, patch: Partial<QueuedRide>) => write(queuedRides().map((q) => (q.id === id ? { ...q, ...patch } : q)));
/** Also for the rider throwing a waiting ride away. */
export const dropQueuedRide = (id: string) => write(queuedRides().filter((q) => q.id !== id));

/** Keep a ride on this phone. Null when storage is full or unavailable. */
export function queueRide(ride: NewRide, now = Date.now()): QueuedRide | null {
  const list = queuedRides();
  // Finishing the same ride twice (a double tap) keeps one.
  const same = list.find((q) => q.ride.riddenAt === ride.riddenAt);
  if (same?.tried) return same;
  const item: QueuedRide = { id: same?.id ?? crypto.randomUUID(), ride, queuedAt: now, tried: false, error: null, refused: false };
  return write([...list.filter((q) => q !== same), item]) ? item : null;
}

/**
 * Finish the ride in progress: queue it, then let go of the active ride. When there's no room for it
 * ("full"), the active ride is left as it was: tell the rider, and offer to try again or send it directly.
 */
export function finishRide(ride: NewRide, active: Omit<ActiveRide, "savedAt">, now = Date.now()): { queued: QueuedRide } | { queued: null; error: "full" } {
  let queued = queueRide(ride, now);
  if (!queued) {
    // The active ride takes room too: give that up for a moment, and put it back if it didn't help.
    clearActiveRide();
    queued = queueRide(ride, now);
    if (!queued) {
      saveActiveRide(active);
      return { queued: null, error: "full" };
    }
  }
  clearActiveRide();
  return { queued };
}

export interface SendResult {
  /** Rides the server confirmed, with their ids there. */
  saved: { queuedId: string; rideId: string; riddenAt: string }[];
  waiting: QueuedRide[];
}

let running: Promise<SendResult> | null = null;

/** Send what's waiting. `force` (the rider asked) includes rides the server refused. Only one runs at a time. */
export function sendQueuedRides(opts: { force?: boolean; server?: RideServer } = {}): Promise<SendResult> {
  return (running ??= send(opts.server ?? api, !!opts.force).finally(() => (running = null)));
}

/**
 * Send one ride and return its id there. `tried`: it was sent before, so look for it first. Called directly only
 * when this phone has no room to queue the ride.
 */
export async function deliver(ride: NewRide, tried: boolean, server: RideServer = api, onSend: () => void = () => {}): Promise<string> {
  const there = tried
    ? (await server.rides()).find((r) => Date.parse(r.riddenAt) === Date.parse(ride.riddenAt) && r.distanceM === ride.distanceM)?.id
    : undefined;
  if (there) return there;
  onSend();
  const { id } = await server.logRide(ride);
  // A login page or captive portal can answer 200 without saving anything.
  if (typeof id !== "string") throw new Error("The server didn't confirm the ride");
  return id;
}

async function send(server: RideServer, force: boolean): Promise<SendResult> {
  const saved: SendResult["saved"] = [];
  const seen = new Set<string>();
  // Re-read each time: a ride finished while an earlier one is on its way goes in this round too.
  for (let q; (q = queuedRides().find((x) => !seen.has(x.id) && (force || !x.refused))); ) {
    seen.add(q.id);
    try {
      const id = await deliver(q.ride, q.tried, server, () => update(q.id, { tried: true }));
      dropQueuedRide(q.id);
      saved.push({ queuedId: q.id, rideId: id, riddenAt: q.ride.riddenAt });
    } catch (e) {
      const status = (e as { status?: number }).status;
      update(q.id, { error: e instanceof Error ? e.message : "offline?", refused: status === 400 || status === 413 });
    }
  }
  return { saved, waiting: queuedRides() };
}

/** Call once when the app opens: sends now, when the connection returns and when the app comes back. */
export function startRideSync(onSaved: (count: number) => void = () => {}) {
  const go = () => {
    if (queuedRides().length) sendQueuedRides().then((r) => { if (r.saved.length) onSaved(r.saved.length); }).catch(() => {});
  };
  addEventListener("online", go);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") go(); });
  go();
}
