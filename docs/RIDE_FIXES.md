# Ride screen fixes (approved 31 Dec 2026)

From the owner's first real ride with a planned route. Deployed 31 Dec 2026, version 998ad38d. The compass, the wake lock and
reading the screen in sunlight still need a real ride. `?debug` keeps a heading log in `kayuh.headingLog`.

## Problems and causes

| Problem | Cause in the code |
|---|---|
| Re-centre is slow or does nothing | `MapView.follow` eases for 800 ms. While stopped, the compass calls `rotateTo` every 250 ms, and in MapLibre each new camera move cancels the one before. Following also resumes by itself after 8 s without moving the map until the next GPS fix, and the button goes away |
| Heading stops following | A twist over 20 degrees, easy while pinch-zooming, sets `rideView` to "free". Re-centre does not set it back |
| Heading points the wrong way | On the route and above 5 km/h the map faces the planned route, not the rider's movement. At 5 km/h it flips between route and compass with no hysteresis. `webkitCompassAccuracy` is ignored. Smoothing is per GPS fix, so it lags about two seconds |
| Can't park where you want | The next leg only starts within 30 m of the planned parking (`atStop` in `Ride.tsx`). There is no other way to restart the leg timer |
| Ending a ride loses the rest of the trip | `endRide` keeps nothing of the remaining stops |
| A ride can be lost | `endRide` calls `clearActiveRide()` in its `catch`, so a ride that can't be saved is thrown away. A ride left open for 14 hours is dropped too |
| Screen sleeps mid-ride | The wake lock is not asked for again after the app was in the background (`FreeRide.tsx` does) |
| Settings icon looks wrong | The `Gear` drawing in `Icons.tsx` has an off-centre hole and uneven teeth |

## Behaviour

- **New leg, any time.** "I've parked, start a new leg here" restarts the free minutes and plans the rest from here, keeping
  the stops and connector sections not reached yet. Undo puts back the old leg, its timer and its route.
- **Another parking spot.** The rider picks from legal parking nearby and ahead. Kayuh routes there within the current leg,
  then on to the remaining stops.
- **Pause.** Stops the ride clock, the leg timer and recording. Paused time is not ride time, and the gap is not ridden
  distance. Survives the app being closed. The rider says on resuming whether they are on the same rental or a new one:
  a rental that was not ended keeps counting, and Kayuh must not pretend otherwise.
- **Finish later.** Saves what was ridden as its own ride ("..., part 1") and keeps the rest as an unfinished trip on this
  phone. Continue plans from where the rider is now, and becomes part 2.
- **End ride.** The ride stays on the phone until the server has it. If saving fails, it is kept and can be tried again.
- **Heading.** Follows real movement. The compass is used only when nearly stopped and when it is trustworthy.
- **Re-centre.** Moves at once, always, and goes back to heading mode if that is what the rider had.

## Order and ownership

| Step | Part | Files |
|---|---|---|
| 1a | Camera and heading (worker) | `map.ts`, `heading.ts`, new `rideCamera.ts`, `Ride.tsx` (camera, compass, GPS heading and wake lock only) |
| 1b | Ride logic (worker) | new `rideLegs.ts`, `trips.ts`, `rideSave.ts`; `activeRide.ts`, `rideSections.ts`, `track.ts`; `packages/router` if needed. Not `Ride.tsx` |
| 2 | Screens (designer) | `Ride.tsx`, `Home`, `Icons.tsx`, CSS. After 1a and 1b |

No database change. Unfinished trips and unsaved rides stay on the phone.
