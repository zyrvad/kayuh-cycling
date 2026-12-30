/**
 * Which way the rider is going. Moving: real movement (GPS course, or the line between recent fixes), steadied by the
 * route only when the two agree. Nearly stopped: a trustworthy compass, else the last heading. No DOM: time is passed in.
 */
import type { LonLat } from "@kayuh/router";
import { angleDiff, bearing, blendAngle } from "./heading.ts";

export type HeadingSource = "course" | "track" | "compass" | "held";

export interface HeadingFix {
  ll: LonLat;
  /** The fix's own timestamp, ms. */
  t: number;
  /** The time now, ms: the same clock as compass readings. */
  now: number;
  kmh: number | null;
  course: number | null;
  accuracy: number | null;
  /** Direction of the route ahead, or null when off it. */
  route: number | null;
}

/** What went in and what came out. Never positions. */
export interface HeadingLog {
  now: number;
  kmh: number | null;
  course: number | null;
  accuracy: number | null;
  route: number | null;
  compass: number | null;
  compassAccuracy: number | null;
  moving: boolean;
  source: HeadingSource;
  heading: number | null;
}

/** The last few minutes, filled only with ?debug. In memory, never sent anywhere. */
export const headingLog: HeadingLog[] = [];
const LOG_MS = 5 * 60_000;

/** Start "moving" at this speed, stop below the lower one: no flapping at walking pace. */
const START_KMH = 5;
const STOP_KMH = 3;
/** One GPS reading this fast is enough; slower (or worked-out) speeds need two in a row. */
const SURE_KMH = 8;
/** Fixes worse than this say nothing about direction. */
const GOOD_ACCURACY_M = 30;
/** Two fixes must be this far apart (and this old) to give a direction. */
const BASE_M = 8;
const BASE_MS = 2000;
/** An older fix than this says nothing about now: under BASE_M in this long is standing still. */
const STALE_BASE_MS = 6000;
/** The route steadies the heading only when it is this close to real movement. */
const ROUTE_AGREES_DEG = 45;
/** iPhone's error estimate for the compass, degrees; negative means invalid. */
const COMPASS_ERROR_DEG = 30;
const COMPASS_FRESH_MS = 3000;
const COMPASS_SMOOTH_MS = 150;

const metres = (a: LonLat, b: LonLat) =>
  Math.hypot((b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]) * 111_195;

export class HeadingTracker {
  heading: number | null = null;
  moving = false;
  source: HeadingSource = "held";
  private history: { ll: LonLat; t: number; accuracy: number }[] = [];
  private wasFast = false;
  private needle: { deg: number; accuracy: number | null; now: number } | null = null;
  /** Running average of (movement - compass): a phone mount at an angle, or near magnets. */
  private off = { x: 0, y: 0, w: 0, n: 0 };
  private loggedAt = 0;

  constructor(private log?: HeadingLog[]) {}

  fix(f: HeadingFix): number | null {
    const accuracy = f.accuracy ?? 0;
    const good = accuracy <= GOOD_ACCURACY_M;
    let anchor: { ll: LonLat; t: number } | undefined;
    if (good) {
      this.history = this.history.filter((h) => f.t - h.t < 15_000 && h.t <= f.t);
      for (let i = this.history.length - 1; i >= 0 && !anchor; i--) {
        const h = this.history[i];
        if (f.t - h.t >= BASE_MS && f.t - h.t <= STALE_BASE_MS && metres(h.ll, f.ll) >= Math.max(BASE_M, accuracy, h.accuracy)) anchor = h;
      }
      this.history.push({ ll: f.ll, t: f.t, accuracy });
    }

    const gps = f.kmh !== null && Number.isFinite(f.kmh) && f.kmh >= 0 ? f.kmh : null;
    let kmh = gps;
    if (kmh === null && good) {
      if (anchor) kmh = (metres(anchor.ll, f.ll) / (f.t - anchor.t)) * 3600;
      else if (f.t - this.history[0].t >= STALE_BASE_MS) kmh = 0;
    }
    if (kmh !== null) {
      const fast = kmh >= START_KMH;
      if (this.moving) this.moving = kmh >= STOP_KMH;
      else this.moving = fast && (this.wasFast || (gps !== null && gps >= SURE_KMH));
      this.wasFast = fast;
    }

    if (this.moving && good) {
      const course = f.course !== null && f.course >= 0 && f.course <= 360 ? f.course : null;
      const going = course ?? (anchor ? bearing(anchor.ll, f.ll) : null);
      if (going !== null) {
        this.learn(going, f.now);
        const agrees = f.route !== null && Math.abs(angleDiff(going, f.route)) <= ROUTE_AGREES_DEG;
        this.heading = agrees ? blendAngle(going, f.route!, 0.5) : going % 360;
        this.source = course !== null ? "course" : "track";
      }
    } else if (!this.moving) this.useCompass(f.now);
    else this.source = "held";

    this.record(f.now, f);
    return this.heading;
  }

  /** A compass reading: degrees, and its error estimate (null when the phone gives none). */
  compass(deg: number, accuracy: number | null, now: number): number | null {
    if (!Number.isFinite(deg) || (accuracy !== null && (accuracy < 0 || accuracy > COMPASS_ERROR_DEG))) {
      this.needle = null;
    } else {
      const last = this.needle;
      const smooth = last && now - last.now < 1000
        ? blendAngle(last.deg, deg, 1 - Math.exp(-(now - last.now) / COMPASS_SMOOTH_MS))
        : (deg + 360) % 360;
      this.needle = { deg: smooth, accuracy, now };
      if (!this.moving) this.useCompass(now);
    }
    if (this.log && now - this.loggedAt >= 1000) this.record(now);
    return this.heading;
  }

  private useCompass(now: number) {
    if (!this.needle || now - this.needle.now > COMPASS_FRESH_MS) { this.source = "held"; return; }
    this.heading = (this.needle.deg + this.offset() + 360) % 360;
    this.source = "compass";
  }

  private learn(going: number, now: number) {
    if (!this.needle || now - this.needle.now > 1500) return;
    const d = (angleDiff(this.needle.deg, going) * Math.PI) / 180;
    const o = this.off;
    o.x = o.x * 0.9 + Math.cos(d);
    o.y = o.y * 0.9 + Math.sin(d);
    o.w = o.w * 0.9 + 1;
    o.n++;
  }

  /** Only a steady difference counts: a phone in a pocket or a bag gives none. */
  private offset(): number {
    const { x, y, w, n } = this.off;
    return n >= 8 && Math.hypot(x, y) / w >= 0.97 ? (Math.atan2(y, x) * 180) / Math.PI : 0;
  }

  private record(now: number, f?: HeadingFix) {
    if (!this.log) return;
    this.loggedAt = now;
    this.log.push({
      now, kmh: f?.kmh ?? null, course: f?.course ?? null, accuracy: f?.accuracy ?? null, route: f?.route ?? null,
      compass: this.needle?.deg ?? null, compassAccuracy: this.needle?.accuracy ?? null,
      moving: this.moving, source: this.source, heading: this.heading,
    });
    while (this.log.length && now - this.log[0].now > LOG_MS) this.log.shift();
  }
}
