/** Rides that are only on this phone so far, where the rider will see them (Home and Rides), with Try again. */
import { useEffect, useState } from "preact/hooks";
import { dropQueuedRide, queuedRides, type QueuedRide } from "../rideSave.ts";
import { ridesChanged, sendRides, showToast } from "../state.ts";
import { km } from "../util.ts";
import { askConfirm } from "./Confirm.tsx";
import { Trash, Upload } from "./Icons.tsx";
import { RideSheet } from "./RideSheet.tsx";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-SG", { weekday: "short", day: "numeric", month: "short" });

export function UnsavedRides() {
  void ridesChanged.value;
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const rides = queuedRides();
  useEffect(() => { if (!rides.length) setOpen(false); }, [rides.length]);
  if (!rides.length) return null;

  const again = async () => {
    if (busy) return;
    setBusy(true);
    const r = await sendRides(true).catch(() => null);
    setBusy(false);
    if (r?.saved.length && !r.waiting.length) showToast(r.saved.length === 1 ? "Ride saved (private)" : `${r.saved.length} rides saved (private)`);
    else showToast(r?.waiting.some((q) => q.refused) ? "Kayuh couldn't accept that ride" : "Couldn't reach Kayuh yet. Your ride is safe here.");
  };
  const discard = async (q: QueuedRide) => {
    if (!(await askConfirm({ title: "Discard this ride?", text: `${q.ride.name}, ${km(q.ride.distanceM)} km. It isn't saved anywhere else.`, action: "Discard ride" }))) return;
    dropQueuedRide(q.id);
    ridesChanged.value++;
  };
  const refused = rides.every((q) => q.refused);
  return (
    <>
      <section class="unsaved" aria-label="Rides not saved yet">
        <Upload size={22} />
        <button class="txt" onClick={() => setOpen(true)}>
          <b>{rides.length === 1 ? "1 ride is only on this phone" : `${rides.length} rides are only on this phone`}</b>
          <span>{refused ? "Kayuh couldn't accept it. Tap to see." : "Saves itself when you're online."}</span>
        </button>
        <button class="btn secondary" disabled={busy} onClick={again}>{busy ? "Trying…" : "Try again"}</button>
      </section>
      {open && (
        <RideSheet title="Only on this phone" text="Kayuh keeps trying whenever you open the app with a connection." onClose={() => setOpen(false)}>
          <ul class="trip-list">
            {rides.map((q) => (
              <li key={q.id}>
                <span class="txt"><b>{q.ride.name}</b><span>{day(q.ride.riddenAt)} · {km(q.ride.distanceM)} km{q.refused ? ` · ${q.error}` : ""}</span></span>
                <button class="icon-btn soft" aria-label={`Discard ${q.ride.name}`} onClick={() => discard(q)}><Trash size={20} /></button>
              </li>
            ))}
          </ul>
          <button class="btn primary tall" disabled={busy} onClick={again}>{busy ? "Trying…" : "Try again"}</button>
          <button class="btn tertiary" onClick={() => setOpen(false)}>Close</button>
        </RideSheet>
      )}
    </>
  );
}
