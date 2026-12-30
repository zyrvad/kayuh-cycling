/**
 * The one owner of the map camera while riding (route or free ride). Position, heading and zoom are targets; one loop
 * moves the map towards all of them together, so a heading update can never cancel a position update (in MapLibre each
 * new camera move cancels the one before). The loop only runs while there is something to move.
 */
import type { LonLat } from "@kayuh/router";
import { angleDiff } from "./heading.ts";

/** Which way the map faces: the way the rider is going, north up, or left as it is (they twisted it themselves). */
export type CameraMode = "heading" | "north" | "free";

/** The part of a MapLibre map the camera needs. */
export interface CameraMap {
  getCenter(): { lng: number; lat: number };
  getZoom(): number;
  getBearing(): number;
  jumpTo(to: { center: [number, number]; zoom: number; bearing: number }): unknown;
}

export interface CameraClock {
  frame(cb: (t: number) => void): number;
  cancelFrame(id: number): void;
  after(cb: () => void, ms: number): unknown;
  cancel(id: unknown): void;
  hidden(): boolean;
}

const browserClock: CameraClock = {
  frame: (cb) => requestAnimationFrame(cb),
  cancelFrame: (id) => cancelAnimationFrame(id),
  after: (cb, ms) => setTimeout(cb, ms),
  cancel: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  hidden: () => document.visibilityState === "hidden",
};

/** Following resumes this long after the last finger leaves the map. */
export const FOLLOW_RESUME_MS = 8000;
const MIN_ZOOM = 16;
const MAX_ZOOM = 18;
/** Time constants: how quickly the map closes on its targets (about 3 of these to get there). */
const MOVE_MS = 220;
const TURN_MS = 300;
const ZOOM_MS = 200;
/** A heading change smaller than this isn't worth turning for. */
const TURN_FROM_DEG = 3;
/** Further than this on screen is a jump, not a long glide. */
const JUMP_PX = 500;
/** A twist this big is meant. During a pinch-zoom (the zoom changed too) it has to be bigger. */
const TWIST_DEG = 30;
const PINCH_TWIST_DEG = 45;

export const deliberateTwist = (twistDeg: number, zoomChange: number) =>
  Math.abs(twistDeg) > (Math.abs(zoomChange) > 0.3 ? PINCH_TWIST_DEG : TWIST_DEG);

export class RideCamera {
  /** True while the map isn't on the rider (they're looking around, or it's on its way back). */
  onAway: (away: boolean) => void = () => {};
  onMode: (mode: CameraMode) => void = () => {};

  private pos: LonLat | null = null;
  private heading: number | null = null;
  private zoomTo: number | null = null;
  private mode: CameraMode = "free";
  /** What the compass button last chose: Re-centre goes back to it after a twist. */
  private chosen: "heading" | "north" = "heading";
  private exploring = false;
  private away = false;
  /** The compass button was tapped while looking around: turn, but don't move. */
  private turnOnly = false;
  private turning = false;
  private snap = false;
  private frameId: number | null = null;
  private lastT: number | null = null;
  private timer: unknown = null;

  constructor(private map: CameraMap, private clock: CameraClock = browserClock) {}

  /** A new position for the rider. */
  follow(ll: LonLat) {
    this.pos = ll;
    if (this.map.getZoom() < MIN_ZOOM) this.zoomTo = MIN_ZOOM;
    this.kick();
  }

  setHeading(deg: number) {
    this.heading = deg;
    this.kick();
  }

  /** The compass button. */
  setMode(mode: "heading" | "north") {
    this.chosen = mode;
    this.setModeTo(mode);
    this.turnOnly = this.exploring;
    this.kick();
  }

  /** The rider twisted the map on purpose: leave it like that until Re-centre or the compass button. */
  userRotated() {
    this.turnOnly = false;
    this.setModeTo("free");
  }

  /** A finger is on the map: nothing from GPS or compass may move it. */
  explore() {
    if (this.timer !== null) { this.clock.cancel(this.timer); this.timer = null; }
    this.stopLoop();
    this.turnOnly = false;
    this.turning = false;
    this.snap = false;
    this.exploring = true;
    this.setAway(true);
  }

  /** The last finger left the map: follow again in a while. */
  release() {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = this.clock.after(() => { this.timer = null; this.resume(); }, FOLLOW_RESUME_MS);
  }

  /** The Re-centre button: there in the next frame, with or without a new fix. */
  recentre() {
    if (this.timer !== null) { this.clock.cancel(this.timer); this.timer = null; }
    if (this.mode === "free") this.setModeTo(this.chosen);
    this.snap = true;
    this.resume();
  }

  /** The page is visible again. */
  wake() {
    this.kick();
  }

  /** The ride is over: forget it, so nothing moves the map afterwards. */
  end() {
    if (this.timer !== null) { this.clock.cancel(this.timer); this.timer = null; }
    this.stopLoop();
    this.pos = this.heading = this.zoomTo = null;
    this.exploring = this.turnOnly = this.turning = this.snap = false;
    this.mode = "free";
    this.chosen = "heading";
    this.setAway(false);
  }

  private resume() {
    this.exploring = this.turnOnly = false;
    if (!this.pos) { this.snap = false; this.setAway(false); }
    else this.zoomTo = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.map.getZoom()));
    this.kick();
  }

  private setModeTo(mode: CameraMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.onMode(mode);
  }

  private setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    this.onAway(away);
  }

  private bearingTarget(): number | null {
    return this.mode === "north" ? 0 : this.mode === "heading" ? this.heading : null;
  }

  private stopLoop() {
    if (this.frameId !== null) this.clock.cancelFrame(this.frameId);
    this.frameId = this.lastT = null;
  }

  private kick() {
    if (this.frameId !== null || this.clock.hidden() || (this.exploring && !this.turnOnly)) return;
    // Most compass readings change nothing: don't even ask for a frame.
    const b = this.bearingTarget();
    const turn = b !== null && (this.turning || this.snap || Math.abs(angleDiff(this.map.getBearing(), b)) > TURN_FROM_DEG);
    const move = !this.exploring && this.pos !== null && (this.away || this.zoomTo !== null || this.pixelsTo(this.pos) > 0.7);
    if (turn || move) this.frameId = this.clock.frame(this.step);
  }

  private pixelsTo([lon, lat]: LonLat): number {
    const c = this.map.getCenter(), k = Math.cos((lat * Math.PI) / 180);
    const metres = Math.hypot((lon - c.lng) * k, lat - c.lat) * 111_195;
    return metres / ((40_075_017 * k) / (512 * 2 ** this.map.getZoom()));
  }

  private step = (t: number) => {
    this.frameId = null;
    if (this.clock.hidden()) { this.lastT = null; return; }
    const dt = this.lastT === null ? 16 : Math.min(1000, Math.max(0, t - this.lastT));
    this.lastT = t;
    const ease = (tau: number) => (this.snap ? 1 : 1 - Math.exp(-dt / tau));
    const c = this.map.getCenter();
    let center: [number, number] = [c.lng, c.lat];
    let zoom = this.map.getZoom(), bearing = this.map.getBearing();
    let more = false, changed = false;

    const b = this.bearingTarget();
    if (b !== null) {
      const d = angleDiff(bearing, b);
      if (this.turning || this.snap || Math.abs(d) > TURN_FROM_DEG) {
        const k = ease(TURN_MS);
        this.turning = Math.abs(d * (1 - k)) > 0.5;
        bearing = this.turning ? bearing + d * k : b;
        more ||= this.turning;
        changed ||= d !== 0;
      }
    } else this.turning = false;

    const moving = !this.exploring && this.pos !== null;
    if (moving && this.pos) {
      const px = this.pixelsTo(this.pos);
      if (this.zoomTo !== null) {
        const dz = this.zoomTo - zoom;
        const k = Math.abs(dz) > 1 ? 1 : ease(ZOOM_MS);
        if (Math.abs(dz * (1 - k)) > 0.02) { zoom += dz * k; more = true; }
        else { zoom = this.zoomTo; this.zoomTo = null; }
        changed ||= dz !== 0;
      }
      if (px > 0.1) {
        const k = px > JUMP_PX ? 1 : ease(MOVE_MS);
        if (px * (1 - k) > 0.7) {
          center = [c.lng + (this.pos[0] - c.lng) * k, c.lat + (this.pos[1] - c.lat) * k];
          more = true;
        } else center = [this.pos[0], this.pos[1]];
        changed = true;
      }
    }
    this.snap = false;
    if (changed) this.map.jumpTo({ center, zoom, bearing });
    // The map's bounds can stop it short of the rider: don't spin on a move that goes nowhere.
    const after = this.map.getCenter();
    if (moving && after.lng === c.lng && after.lat === c.lat && !this.turning && this.zoomTo === null) more = false;
    if (more) this.frameId = this.clock.frame(this.step);
    else {
      this.lastT = null;
      this.turnOnly = false;
      if (!this.exploring) this.setAway(false);
    }
  };
}
