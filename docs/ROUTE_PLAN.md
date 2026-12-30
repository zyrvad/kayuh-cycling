# Route planning, sharing and park connectors (approved 29 Dec 2026)

From the owner's notes after planning a Punggol ride. Phase 1 went live on 29 Dec 2026. The owner has picked the
Phase 2 designs (below).

## Owner's problems

1. Adding a stop is unintuitive: the new row says "Tap the map…", which hides that tapping it opens search. Nothing
   shows which row is new or being filled in.
2. Saved routes reopen with "Stop 1", "Stop 2": the names are gone.
3. Routes can only be shared with people who can sign in to Kayuh. Wanted: a graphic with the useful details, and
   something that opens in Google Maps or Apple Maps.
4. Well-known park connectors (for example the North Eastern Riverine Loop) are hard to put in a route. Wanted:
   connectors in view highlighted, and selectable on the map.
5. Think about the whole planning experience, not only the four fixes.

## Causes found in the code

- `addStop()` in `web/src/state.ts` inserts an empty point. The plan effect then clears `results`, so the current
  route vanishes. Cancel only clears `pickIndex` and leaves the empty row behind.
- `toNewRoute()` in `Plan.tsx` saves `points` as positions only. `openSaved()` in `Tabs.tsx` makes up the labels.
- The share link sits behind Cloudflare Access.
- Tapping a path only shows a popup. NParks loop names are in `data/raw/gov/park_connector_loop.geojson`
  (`PCN_LOOP`, `PARK`) but never reach the app. 91-98% of each main loop is within 15 m of a rideable path.

## One route list

Places and park connector sections are both items in one ordered list, reordered and removed the same way. The bottom
bar is Save, Share, Start ride. Send to watch lives in Share.

## Shared contract

- **Stop names:** `pointNames?: (string | null)[]`, same length and order as `points`, up to 80 characters each. Null
  means unnamed. Generic labels ("My location", "Dropped pin", "Stop 2") are sent as null. Optional everywhere, so
  older routes still open.
- **Connector sections:** the router takes the line of the section, never edge IDs (they change on every rebuild).

## Phase 1

| Part | Owner | Files |
|---|---|---|
| Stop flow, bottom bar, saving and showing names | designer | `web/src`, `web/test` |
| Mock-ups: 3 route pictures, 2 connector pickers | designer | `docs/design/route-plan/` |
| Stop names on the server, security fixes, OneMap reasons | worker | `worker/` |
| Named connectors file, routing along a section | worker | `pipeline/`, `packages/router/`, `web/public/data/connectors.json` |

## Phase 2

Owner's choices (29 Dec 2026), from `docs/design/route-plan/`:

- **Route picture:** all three styles. The person sharing picks A (map), B (line) or C (shape) when exporting.
- **Connector picker:** Picker 1, tap the map.


- Share sheet: route picture, Google Maps, Apple Maps, GPX. Hide the exact start by default when it is "My location".
- Connector picker: highlight in view, tap for details, whole or part, browse by loop, add to the route list.
- Connector data to tidy first: Sengkang Riverside Park's paths retrace 882 m, so its 3.7 km is too long. A few
  connectors are still under 80% matched (Lorong Halus 69%, Loyang 74%, Clementi Wood lower), so the picker should
  show the rideable length, not the official one.
- A connector's `lengthM` adds up every bank and branch (Punggol Waterway 11.9 km). "Add all" must use one end-to-end
  path and its length (the mock-ups show 4.2 km), never the total.
- On a mid-ride reroute, pass the router only the part of a section not yet ridden.
- Later: a public web page per route. It needs part of Cloudflare Access opened, so it gets its own review.

### Phase 2 contract

```ts
/** A stretch of a named park connector in a route. Geometry only, never edge IDs. */
interface RouteSection {
  after: number;  // comes after this point: 0 to points.length - 2, never decreasing along the list
  name: string;   // "Punggol Waterway", up to 80 characters
  id?: string;    // connector id from connectors.json, only a hint: it may not exist after a rebuild
  line: string;   // encoded polyline (precision 5), in riding direction, up to 4,000 characters
}
```

- Saved as `sections?: RouteSection[] | null` on routes and group rides, 10 at most. Returned wherever `points` are.
  Missing or null on older routes. Loop-mode routes have none.
- The planner passes them to the router as `along`. The API type lives in `web/src/api.ts`.
- `connectors.json`: use a path's own `m`, never the connector's `lengthM`, for anything the rider sees as a distance to
  ride. Each path gets `marks: {m, name}[]`, places along it that make good section ends.

### Phase 2 file ownership

| Part | Files |
|---|---|
| Sharing (designer) | `ShareSheet.tsx`, `Tabs.tsx`, `gpxExport.ts`, `mapSnapshot.ts`, `RouteCard.tsx`, new `web/src/share/`; in `Plan.tsx` only the `<ShareSheet>` element and `shareSummary` |
| Connector picker (designer) | the rest of `web/src`, including `state.ts`, `stops.ts`, `savedRoutes.ts`, `api.ts`, `map.ts` |
| Storage and data (worker) | `worker/`, `pipeline/`, `connectors.json`, `docs/DATA.md` |

### Hide exact start

On by default when the start is "My location" or has no name of its own. It removes the first ~200 m (and the last, when
the route ends back there) from the picture, the map links and the route file, moves the start marker there, and keeps
"My location" out of titles, captions and file names. Crew sharing and Kayuh links are unchanged: they need the real start.

## Map link facts (checked 29 Dec 2026)

- Google: `https://www.google.com/maps/dir/?api=1&origin=&destination=&waypoints=a%7Cb&travelmode=bicycling`. No key.
  Up to 3 waypoints in mobile browsers, 9 otherwise. 2,048 characters at most.
- Apple: `https://maps.apple.com/directions?source=&destination=&waypoint=&waypoint=&mode=cycling`. The waypoint
  parameter repeats. iOS 18.4 or later.
- Both work out their own path, so the picture and the GPX are the only exact versions.
