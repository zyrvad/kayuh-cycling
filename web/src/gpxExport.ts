/** Planned route to a GPX file for the watch (Huawei Health, Zepp): named waypoints for parking and leg breaks come from the router. */
import type { RouteResult } from "@kayuh/router";
import type { SavedRoute } from "./api.ts";
import { router } from "./routerClient.ts";
import { cap, showToast } from "./state.ts";
import { decodePolyline } from "./util.ts";

export type Sent = "shared" | "saved" | "cancelled";

/** Hand a file to the phone's share sheet, or download it where that can't take files. Call it straight from a tap: iPhones insist. */
export async function sendFile(file: File, text?: string): Promise<Sent> {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], ...(text ? { text } : {}) });
      return "shared";
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return "cancelled";
      // Refused for another reason: the download below still gets it out.
    }
  }
  saveFile(file);
  return "saved";
}

export function saveFile(file: File) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export const gpxFile = (gpx: string, name: string) => new File([gpx], name, { type: "application/gpx+xml" });
export const GPX_SAVED = "GPX downloaded: import it in Huawei Health (Me › My route) or Zepp";

/** Your own watch gets the whole route, exact start included. The share sheet's route file is the one for other people. */
export async function sendToWatch(r: RouteResult, name: string) {
  const gpx = await router.gpx(r, name);
  // On iPhone the share sheet can hand the file straight to Huawei Health or Zepp.
  if (await sendFile(gpxFile(gpx, `${name.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "kayuh-route"}.gpx`)) === "saved") showToast(GPX_SAVED);
}

export type Replannable = Pick<SavedRoute, "name" | "points" | "prefs"> & Partial<Pick<SavedRoute, "profile" | "distanceM" | "sections">>;

/** A saved route stores its stops, not the full plan, so it's planned again with its own preferences: the option that was saved. */
export async function planSaved(saved: Replannable): Promise<RouteResult> {
  const along = (saved.sections ?? []).map(({ after, line }) => ({ after, line: decodePolyline(line) }));
  const routes = await router.plan({ points: saved.points, prefs: saved.prefs, capMinutes: cap.value, ...(along.length ? { along } : {}) });
  const off = (r: RouteResult) => Math.abs(r.distanceM - (saved.distanceM ?? r.distanceM));
  const route = routes.find((r) => r.profile === saved.profile) ?? routes.slice().sort((a, b) => off(a) - off(b))[0];
  if (!route) throw new Error("Couldn't plan this route again. Open it to check its stops.");
  return route;
}

export async function sendSavedToWatch(saved: Replannable) {
  await sendToWatch(await planSaved(saved), saved.name);
}
