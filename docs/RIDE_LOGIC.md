# Ride logic: what the screens call

Modules in `web/src`. Ride functions are plain: they take the `ActiveRide` and return a new one. **Keep that one object
in a ref and save it whole**: `saveActiveRide(withTrack(ride, rec))`. Listing fields by hand (today's `persist`) drops
pause, spot, part and names. `rec = recorderFor(ride)` replaces `new TrackRecorder(...)`. `route` below is `ride.route`.

| When | Call |
|---|---|
| Ride screen opens | `loadActiveRide()`, then `isStillOpen(ride)` **before saving anything** (a save makes it look fresh) |
| Still open: continue | `reopenRide(ride, now, sameRental, rec)` |
| Still open: save / finish later | as below, with `endAt: rideEndAt(ride)` (`finishLater` does this itself) |
| Each second | `legNumber(ride)`, `freeLeftS(ride, now)` (null = own bike; use `legElapsedS`), `rideTimeS(ride, now)` |
| "Start a new leg here", and the planned "start leg n" | `const {ride, undo} = restartLeg(ride, now, rec)`, save; then re-plan (next row) |
| Re-plan (new leg, off route, MRT) | `p = restRequest(ride, here, now, prefs.value, {to?})`; `router.plan(p.request)`; `applyRoute(ride, routes, p)` |
| Going to the MRT | `applyRoute(setAside(ride, here), routes, p)`: the rest of the plan stays in `ride.kept`, so "Finish later" still keeps it |
| Undo | `undoLeg(ride, undo, rec)`, save, redraw the route |
| "Another parking spot" | `rankParking(await router.pois(), {here, route, idx, freeLeftS, speedKmh})` |
| Spot picked | `restRequest(..., {spot: s.ll})`, `router.plan`, `applyRoute` |
| Pause | `pauseRide(ride, now)`, save. While paused: no `rec.add`, no re-route |
| Resume | ask "same rental?", `resumeRide(ride, now, sameRental, rec)`; if false, re-plan and offer `undo` |
| End ride | `r = rideRecord(ride, rec, {name, endAt, paceFactor, sim})` (name from `rideTitle`); `finishRide(r, ride)`; `sendQueuedRides()` |
| Finish later | `finishLater(ride, rec, here, prefs.value, {now, name, paceFactor, sim})`, then `sendQueuedRides()` |
| Part 2+ ends with "End ride" | also `deleteTrip(ride.tripId)` (ask first if stops are left) |
| Home / trips list | `listTrips()`, `deleteTrip(id)` |
| Continue a trip | `c = continueTrip(trip, here)`; `router.plan(c.request)`; `saveActiveRide(nextPartRide(c, routes[0], now))`, open the ride screen |
| Unsaved rides | `queuedRides()`, `sendQueuedRides({force: true})`, `dropQueuedRide(id)` (confirm: it is lost) |

`startRideSync` (already in `main.tsx`) retries on app open, reconnect and return to the app.

## States to handle

- **Re-plan:** `router.plan` throws, returns none, or `applyRoute` gives null (leg changed or undone meanwhile). The
  timer has already restarted and the old route stays: say so and offer to try again. `applyRoute` needs the *current* ride.
- **Parking list:** empty; `fits: false` (label it "over your free time"); distance and minutes are estimates.
- **Paused:** the rental countdown is still real. Say "if you haven't ended the rental, it is still counting".
- **Save:** `finishRide` gives `error: "full"` (ride still active: keep the screen, offer retry, or `deliver(record, tried)` to send it straight to the server). After sending, the ride is
  in `saved` (open `rideId`) or in `waiting` ("kept on this phone"), with `error`; `refused` means only a manual retry. Signed
  out works (saved against this device).
- **Finish later:** `"full"` = 20 trips, delete one first; `"storage"` = no room. Either way the ride is still active.
- **Continue:** `request: null` = already there (offer delete); `far` = `awayM` from where it stopped; `destinationOnly`.
  Show `trip.part + 1`, `doneM`, `leftM`, `stops[].name` (may be null).
