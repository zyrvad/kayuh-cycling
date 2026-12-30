/** Home: a trip that was stopped part way (Finish later), with Continue and a way to remove it. */
import type { RouteResult } from "@kayuh/router";
import { useEffect, useRef, useState } from "preact/hooks";
import { isGeneric } from "../pointNames.ts";
import { router } from "../routerClient.ts";
import { beginRide, locate, showToast } from "../state.ts";
import { continueTrip, deleteTrip, listTrips, nextPartRide, type Continuation, type Trip } from "../trips.ts";
import { duration, km } from "../util.ts";
import { askConfirm } from "./Confirm.tsx";
import { Play, Trash } from "./Icons.tsx";
import { RideSheet } from "./RideSheet.tsx";

const named = (n: string | null | undefined) => (n && !isGeneric(n) ? n : null);
const leftLine = (t: Trip) => {
  const stop = named(t.stops[0]?.name);
  return `${km(t.leftM)} km left${stop ? ` · ${t.stops.length > 1 ? "next stop" : "to"} ${stop}` : ""}`;
};
const doneLine = (t: Trip) => `${t.part === 1 ? "Part 1" : `${t.part} parts`} done, ${km(t.doneM)} km`;

export function UnfinishedTrips() {
  const [trips, setTrips] = useState(listTrips);
  const [all, setAll] = useState(false);
  const [going, setGoing] = useState<Trip | null>(null);
  if (!trips.length) return null;

  const remove = async (t: Trip) => {
    if (!(await askConfirm({ title: "Remove this trip?", text: `The ${km(t.leftM)} km left of ${t.name} will be gone. Rides you've saved stay.`, action: "Remove trip" }))) return;
    if (!deleteTrip(t.id)) return showToast("Couldn't remove it. Try again.");
    const left = listTrips();
    setTrips(left);
    setGoing(null);
    if (left.length < 2) setAll(false);
  };
  const [t, ...more] = trips;
  return (
    <>
      <section class="trip-card" aria-label="Unfinished trip">
        <span class="trip-tag">Unfinished trip · part {t.part + 1} next</span>
        <b class="trip-name">{t.name}</b>
        <div class="trip-bar" aria-hidden="true"><span style={{ width: `${Math.round((100 * t.doneM) / Math.max(1, t.doneM + t.leftM))}%` }} /></div>
        <span class="trip-meta"><b>{leftLine(t)}</b><span>{doneLine(t)}</span></span>
        <div class="row gap-8">
          <button class="btn primary grow" onClick={() => setGoing(t)}><Play />Continue</button>
          <button class="icon-btn outline" aria-label={`Remove ${t.name}`} onClick={() => remove(t)}><Trash size={20} /></button>
        </div>
        {more.length > 0 && <button class="btn tertiary sm" onClick={() => setAll(true)}>{more.length} more unfinished</button>}
      </section>

      {all && !going && (
        <RideSheet key="all" title="Unfinished trips" onClose={() => setAll(false)}>
          <ul class="trip-list">
            {trips.map((x) => (
              <li key={x.id}>
                <span class="txt"><b>{x.name}</b><span>{leftLine(x)}</span></span>
                <button class="btn secondary trip-go" onClick={() => setGoing(x)}>Continue</button>
                <button class="icon-btn soft" aria-label={`Remove ${x.name}`} onClick={() => remove(x)}><Trash size={20} /></button>
              </li>
            ))}
          </ul>
          <button class="btn tertiary" onClick={() => setAll(false)}>Close</button>
        </RideSheet>
      )}
      {going && <ContinueTrip key={going.id} trip={going} onClose={() => setGoing(null)} onRemove={() => remove(going)} />}
    </>
  );
}

type Step = { k: "finding" | "planning" | "nowhere" | "there" | "none" | "nodata" } | { k: "ready"; c: Continuation; route: RouteResult };

/** Plans the rest from where the rider is now, then waits for them to unlock the bike. */
function ContinueTrip({ trip, onClose, onRemove }: { trip: Trip; onClose: () => void; onRemove: () => void }) {
  const [step, setStep] = useState<Step>({ k: "finding" });
  const live = useRef(true);
  const plan = async () => {
    const show = (s: Step) => { if (live.current) setStep(s); };
    show({ k: "finding" });
    const here = await locate();
    if (!live.current) return;
    if (!here) return show({ k: "nowhere" });
    const c = continueTrip(trip, here);
    if (!c.request) return show({ k: "there" });
    show({ k: "planning" });
    try {
      const route = (await router.plan(c.request))[0];
      show(route ? { k: "ready", c, route } : { k: "none" });
    } catch (e) {
      // The router says "no path" in its own words; anything about loading means the map data isn't here yet.
      show({ k: /load|fetch|network|HTTP/i.test(e instanceof Error ? e.message : "") ? "nodata" : "none" });
    }
  };
  useEffect(() => { plan(); return () => { live.current = false; }; }, []);

  const last = named(trip.stops.at(-1)?.name);
  if (step.k === "ready") {
    const { c, route } = step;
    const rental = trip.capMinutes !== null;
    const n = route.legs.length;
    return (
      <RideSheet key="ready" title={`Part ${trip.part + 1}: ${km(route.distanceM)} km`} onClose={onClose}
        text={<>
          <p>About {duration(route.timeS)}{rental && n > 1 ? `, ${n} rentals` : ""}, {c.destinationOnly ? `straight to ${last ?? "the end"}` : `${c.stops.length - 1 > 0 ? `${c.stops.length - 1} stop${c.stops.length === 2 ? "" : "s"} on the way` : "along the rest of your route"}`}.</p>
          {c.far && <p>You're {km(c.awayM)} km from where you stopped, so it starts from here.</p>}
        </>}>
        <button class="btn primary tall" onClick={() => beginRide(nextPartRide(c, route, Date.now()))}>{rental ? "I've unlocked: start" : "Start"}</button>
        <button class="btn tertiary" onClick={onClose}>Not now</button>
      </RideSheet>
    );
  }
  const words: Record<Exclude<Step["k"], "ready">, [string, string]> = {
    finding: ["Finding you…", ""],
    planning: ["Planning the rest…", ""],
    nowhere: ["Where are you?", "Kayuh couldn't get your location. Allow it for this app, or step outside, then try again."],
    there: ["You're already there", `This is ${last ?? "the end of the trip"}. Nothing is left to ride.`],
    none: ["No route from here", "Move closer to a path or a road, then try again."],
    nodata: ["The map isn't loaded yet", "Check your connection, then try again."],
  };
  const waiting = step.k === "finding" || step.k === "planning";
  return (
    <RideSheet key={step.k} title={words[step.k][0]} text={words[step.k][1] || trip.name} onClose={onClose}>
      {step.k === "there" ? <button class="btn primary tall" onClick={onRemove}>Remove trip</button>
        : !waiting && <button class="btn primary tall" onClick={plan}>Try again</button>}
      <button class="btn tertiary" onClick={onClose}>{waiting ? "Cancel" : "Close"}</button>
    </RideSheet>
  );
}
