/** Client for the Kayuh Worker API (worker/src/index.ts). */
import type { LonLat, Prefs } from "@kayuh/router";
import type { RideStats, TrackJson } from "./track.ts";

const DEVICE_KEY = "kayuh.device";

function deviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    // Private mode without storage: a per-session id still works.
    return (deviceId as any).fallback ??= crypto.randomUUID();
  }
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Local development only: the Worker honours this header when DEV_AUTH=1 (never in production). */
export function devEmail(): string | null {
  try {
    return localStorage.getItem("kayuh.devEmail");
  } catch {
    return null;
  }
}

export function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { "X-Kayuh-Device": deviceId() };
  const dev = devEmail();
  if (dev) h["X-Dev-Email"] = dev;
  return h;
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error ?? `Request failed (${res.status})`, res.status);
  return json as T;
}

export interface Place { name: string; address: string; postal: string; lat: number; lon: number }
export interface Conditions {
  forecast: { area: string; text: string; validUntil: string; rainLikely: boolean } | null;
  tempC: { value: number; station: string } | null;
  heat: { wbgt: number; level: string; station: string } | null;
}
/** A stretch of a named park connector in a route. Geometry only, never edge IDs. */
export interface RouteSection {
  /** Comes after this point: 0 to points.length - 2, never decreasing along the list. */
  after: number;
  name: string;
  /** Connector id, only a hint: it may not exist after a rebuild. */
  id?: string;
  /** Encoded polyline, in riding direction. */
  line: string;
}
export interface SavedRoute {
  id: string; name: string; mode: "ab" | "loop" | "explore" | "freeform"; profile: "nicest" | "balanced" | "direct";
  points: LonLat[];
  /** One per point; null where nobody named it. Missing on routes saved before names were kept. */
  pointNames?: (string | null)[] | null;
  /** Park connector sections to ride along. Missing or null on older routes, and on loops. */
  sections?: RouteSection[] | null;
  prefs: Prefs; distanceM: number; timeS: number; tierM: number[]; legs: number;
  polyline: string; shareToken: string | null; updatedAt: string;
}
export type NewRoute = Omit<SavedRoute, "id" | "shareToken" | "updatedAt">;
export interface Ride {
  id: string; routeId: string | null; name: string; riddenAt: string; distanceM: number; timeS: number;
  tierM: number[]; polyline: string; source: "planned" | "recorded" | "gpx"; visibility: "private" | "crew";
  /** Kayuh's base-model estimate for the part actually ridden, for pace learning. */
  predictedS: number | null;
  /** Summary of a recorded ride (null for older or planned-only rides). */
  stats: RideStats | null;
  hasTrack: boolean;
  /** How hard it felt, 1-10 (yours only, like all heart-rate, effort and power data). */
  rpe?: number | null;
  /** The crews it's shared with, and whether your followers see it (your own rides only). */
  sharedCrewIds: string[];
  shareFollowers: boolean;
}
export interface Person { id: string; name: string; avatar: string | null }
/** Fields only the rider gets in RideDetail. */
type OwnerOnly = "sharedCrewIds" | "shareFollowers" | "source" | "visibility" | "predictedS" | "routeId" | "rpe";
/**
 * One ride, yours or someone else's you're allowed to see. Others' rides come without the GPS
 * track, with the line trimmed 200 m at each end, and without how it was recorded or who else sees it.
 */
export interface RideDetail extends Omit<Ride, OwnerOnly>, Partial<Pick<Ride, OwnerOnly>> {
  track?: TrackJson | null; mine: boolean; rider: Person; kudos: number; kudoed: boolean; comments: number;
}
export interface RideSharing { crewIds: string[]; followers: boolean }
export interface FeedItem {
  id: string; name: string; riddenAt: string; distanceM: number; timeS: number; tierM: number[]; polyline: string;
  stats: RideStats | null; mine: boolean; rider: Person; kudos: number; kudoed: boolean; comments: number;
  /** Your crews it's shared with. */
  crews: { id: string; name: string }[];
}
export interface RideComment { id: string; body: string; createdAt: string; author: Person; mine: boolean; canDelete: boolean }
export interface FollowInfo {
  code: string; privateAccount: boolean;
  followers: Person[]; following: Person[];
  /** People asking to follow you, and requests you've sent that are still waiting. */
  requests: Person[]; outgoing: Person[];
  /** Crewmates you don't follow yet. */
  suggestions: Person[];
}
/** Body numbers for heart-rate zones and power metrics; all optional (null = not set). */
export interface PhysiologySettings { birthYear: number | null; maxHr: number | null; restHr: number | null; ftpW: number | null; weightKg: number | null }
export interface Me extends PhysiologySettings {
  id: string | null; email: string | null; displayName: string | null;
  operator: "helloride" | "anywheel" | "own"; capMinutes: number; speedKmh: number; signedIn: boolean;
  /** URL of your profile picture, or null. */
  avatar: string | null;
}
export interface CrewSummary { id: string; name: string; role: "owner" | "member"; members: number; nextRide: string | null }
export interface CrewMember { id: string; name: string; operator: Me["operator"]; capMinutes: number; role: "owner" | "member"; me: boolean; avatar: string | null }
export interface GroupRideSummary {
  id: string; crewId: string; crewName?: string; title: string; startsAt: string;
  meet: { name: string; lon: number; lat: number }; distanceM: number; timeS: number; tierM: number[]; legs: number;
  going: number; myStatus: RsvpStatus | null;
}
export type RsvpStatus = "going" | "maybe" | "no";
export interface CrewDetail { id: string; name: string; role: "owner" | "member"; inviteCode: string; members: CrewMember[]; rides: GroupRideSummary[] }
export interface CrewRide {
  id: string; name: string; riddenAt: string; distanceM: number; timeS: number; tierM: number[]; polyline: string; rider: string; mine: boolean;
  stats?: RideStats | null; avatar?: string | null;
}
export interface CrewRoute {
  id: string; name: string; mode: SavedRoute["mode"]; profile: SavedRoute["profile"]; points: LonLat[]; pointNames?: SavedRoute["pointNames"]; sections?: SavedRoute["sections"]; prefs: Prefs;
  distanceM: number; timeS: number; tierM: number[]; legs: number; polyline: string;
  note: string | null; sharedAt: string; sharedBy: string; mine: boolean; canRemove: boolean;
}
export interface GroupRideDetail {
  id: string; crewId: string; crewName: string; title: string; startsAt: string; notes: string | null;
  meet: { name: string; lon: number; lat: number };
  route: { name: string; points: LonLat[]; pointNames?: SavedRoute["pointNames"]; sections?: SavedRoute["sections"]; prefs: Prefs; distanceM: number; timeS: number; tierM: number[]; legs: number; polyline: string };
  people: { id: string; name: string; operator: Me["operator"]; capMinutes: number; status: RsvpStatus | null; me: boolean; avatar: string | null }[];
  strictestCapMinutes: number | null;
  canDelete: boolean;
}
export interface NewGroupRide {
  title: string; startsAt: string; notes?: string; meet: { lon: number; lat: number; name: string };
  route: { name: string; profile: string; points: LonLat[]; pointNames?: SavedRoute["pointNames"]; sections?: SavedRoute["sections"]; prefs: Prefs; distanceM: number; timeS: number; tierM: number[]; legs: number; polyline: string };
}

export const api = {
  search: (q: string) => req<{ places: Place[] }>("GET", `/api/search?q=${encodeURIComponent(q)}`).then((r) => r.places),
  conditions: ([lon, lat]: LonLat) => req<Conditions>("GET", `/api/conditions?lat=${lat}&lon=${lon}`),
  me: () => req<Me>("GET", "/api/me"),
  /** Physiology fields left out keep their saved value; null clears one. */
  saveMe: (me: { operator: Me["operator"]; capMinutes: number; speedKmh: number; displayName?: string } & Partial<PhysiologySettings>) => req<Me>("PUT", "/api/me", me),
  setAvatar: (image: string) => req<{ avatar: string }>("PUT", "/api/me/avatar", { image }),
  removeAvatar: () => req("DELETE", "/api/me/avatar"),
  crews: () => req<{ crews: CrewSummary[] }>("GET", "/api/crews").then((r) => r.crews),
  createCrew: (name: string) => req<{ id: string; inviteCode: string }>("POST", "/api/crews", { name }),
  joinCrew: (code: string) => req<{ crewId: string; name: string }>("POST", "/api/crews/join", { code }),
  crew: (id: string) => req<CrewDetail>("GET", `/api/crews/${id}`),
  renameCrew: (id: string, name: string) => req("PATCH", `/api/crews/${id}`, { name }),
  newInvite: (id: string) => req<{ inviteCode: string }>("POST", `/api/crews/${id}/invite`),
  leaveCrew: (id: string) => req("DELETE", `/api/crews/${id}/members/me`),
  crewRides: (id: string) => req<{ rides: CrewRide[] }>("GET", `/api/crews/${id}/rides`).then((r) => r.rides),
  crewRoutes: (id: string) => req<{ routes: CrewRoute[] }>("GET", `/api/crews/${id}/routes`).then((r) => r.routes),
  shareRouteToCrew: (crewId: string, routeId: string, note?: string) => req("POST", `/api/crews/${crewId}/routes`, { routeId, note }),
  unshareCrewRoute: (crewId: string, routeId: string) => req("DELETE", `/api/crews/${crewId}/routes/${routeId}`),
  planGroupRide: (crewId: string, ride: NewGroupRide) => req<{ id: string }>("POST", `/api/crews/${crewId}/group-rides`, ride),
  groupRides: () => req<{ rides: GroupRideSummary[] }>("GET", "/api/group-rides").then((r) => r.rides),
  groupRide: (id: string) => req<GroupRideDetail>("GET", `/api/group-rides/${id}`),
  rsvp: (id: string, status: RsvpStatus) => req("PUT", `/api/group-rides/${id}/rsvp`, { status }),
  deleteGroupRide: (id: string) => req("DELETE", `/api/group-rides/${id}`),
  /** The ride as an .ics file (fetched with auth headers, then handed to the calendar). */
  groupRideIcs: async (id: string) => {
    const res = await fetch(`/api/group-rides/${id}/ics`, { headers: authHeaders() });
    if (!res.ok) throw new ApiError("Couldn't make the calendar file", res.status);
    return res.blob();
  },
  routes: () => req<{ routes: SavedRoute[] }>("GET", "/api/routes").then((r) => r.routes),
  saveRoute: (r: NewRoute) => req<{ id: string }>("POST", "/api/routes", r),
  deleteRoute: (id: string) => req("DELETE", `/api/routes/${id}`),
  shareRoute: (id: string) => req<{ token: string }>("POST", `/api/routes/${id}/share`),
  shared: (token: string) => req<{ route: SavedRoute }>("GET", `/api/share/${token}`).then((r) => r.route),
  rides: () => req<{ rides: Ride[] }>("GET", "/api/rides").then((r) => r.rides),
  goals: () => req<{ goals: import("./fitness.ts").Goal[] }>("GET", "/api/goals").then((r) => r.goals),
  setGoal: (g: Omit<import("./fitness.ts").Goal, "id">) => req<{ goal: import("./fitness.ts").Goal }>("PUT", "/api/goals", g).then((r) => r.goal),
  deleteGoal: (id: string) => req("DELETE", `/api/goals/${id}`),
  ride: (id: string) => req<{ ride: RideDetail }>("GET", `/api/rides/${id}`).then((r) => r.ride),
  crewFeed: () => req<{ rides: CrewRide[] }>("GET", "/api/crew-rides").then((r) => r.rides),
  logRide: (r: Omit<Ride, "id" | "visibility" | "routeId" | "predictedS" | "stats" | "hasTrack" | "sharedCrewIds" | "shareFollowers" | "rpe"> & {
    routeId?: string | null; predictedS?: number | null; track?: TrackJson | null; stats?: RideStats | null; rpe?: number | null;
  }) => req<{ id: string }>("POST", "/api/rides", r),
  setRideVisibility: (id: string, visibility: Ride["visibility"]) => req("PATCH", `/api/rides/${id}`, { visibility }),
  deleteRide: (id: string) => req("DELETE", `/api/rides/${id}`),
  /** Rate how hard a ride felt, 1-10 (null clears it). */
  setRideEffort: (id: string, rpe: number | null) => req<{ rpe: number | null }>("PUT", `/api/rides/${id}/effort`, { rpe }),
  /** Replace a ride's track and stats (adding watch data to a recorded ride). Owner only. */
  putRideTrack: (id: string, body: { track: TrackJson; stats: RideStats }) => req<{ ok: true }>("PUT", `/api/rides/${id}/track`, body),
  /** Mint a 24 h upload token for the iOS Shortcut that sends Apple Health heart rate for this ride. Owner only. */
  hrToken: (id: string) => req<{ token: string; uploadUrl: string; start: string; end: string }>("POST", `/api/rides/${id}/hr-token`),
  /** Heart rate a Shortcut uploaded and the app hasn't merged yet. Owner only. */
  hrPending: (id: string) => req<{ samples: { t: string; bpm: number }[] }>("GET", `/api/rides/${id}/hr-pending`).then((r) => r.samples),
  clearHrPending: (id: string) => req("DELETE", `/api/rides/${id}/hr-pending`),
  rideSharing: (id: string) => req<RideSharing>("GET", `/api/rides/${id}/sharing`),
  setRideSharing: (id: string, s: RideSharing) => req<RideSharing>("PUT", `/api/rides/${id}/sharing`, s),

  feed: (before?: string | null, limit = 20) =>
    req<{ items: FeedItem[]; next: string | null }>("GET", `/api/feed?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}`),
  /** `kudos` is missing when you took yours back from a ride you can no longer see. */
  kudos: (id: string, on: boolean) => req<{ kudos?: number; kudoed: boolean }>(on ? "POST" : "DELETE", `/api/rides/${id}/kudos`),
  comments: (id: string) => req<{ comments: RideComment[] }>("GET", `/api/rides/${id}/comments`).then((r) => r.comments),
  addComment: (id: string, body: string) => req<{ comment: RideComment }>("POST", `/api/rides/${id}/comments`, { body }).then((r) => r.comment),
  deleteComment: (id: string) => req("DELETE", `/api/comments/${id}`),

  followInfo: () => req<FollowInfo>("GET", "/api/me/follow"),
  setPrivateAccount: (privateAccount: boolean) => req<{ privateAccount: boolean }>("PUT", "/api/me/follow", { privateAccount }),
  newFollowCode: () => req<{ code: string }>("POST", "/api/me/follow/code"),
  /** By follow-link code, or by id for a crewmate. */
  follow: (who: { code: string } | { userId: string }) =>
    req<{ status: "pending" | "accepted"; user: { id: string; name: string } }>("POST", "/api/follow", who),
  acceptFollower: (userId: string) => req("POST", `/api/follow/requests/${userId}/accept`),
  declineFollower: (userId: string) => req("DELETE", `/api/follow/requests/${userId}`),
  unfollow: (userId: string) => req("DELETE", `/api/following/${userId}`),
  removeFollower: (userId: string) => req("DELETE", `/api/followers/${userId}`),
};
