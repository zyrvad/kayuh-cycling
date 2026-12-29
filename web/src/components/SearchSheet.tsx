import { useEffect, useRef, useState } from "preact/hooks";
import { api, type Place } from "../api.ts";
import { locate, myLocation } from "../state.ts";
import type { PlanPoint } from "../stops.ts";
import { Close, Locate, Pin, Search } from "./Icons.tsx";

/** Full-screen search for one place (the start, a stop or the end). */
export function SearchSheet({ title, onPick, onMap, onClose }: {
  title: string;
  onPick: (p: PlanPoint) => void;
  /** "Pick on the map": close the search and keep waiting for a tap. */
  onMap: () => void;
  /** Closed without choosing. */
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    if (q.trim().length < 2) return setPlaces(null);
    let live = true;
    const t = setTimeout(() => {
      api.search(q).then((p) => { if (live) { setPlaces(p); setError(null); } }).catch((e) => { if (live) setError(e.message); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  return (
    <div class="sheet-full" role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <div class="search-head">
        <label class="searchbox">
          <Search />
          <span class="sr">{title}</span>
          <input ref={input} type="search" value={q} placeholder="Place or postal code"
            onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        </label>
        <button class="icon-btn" aria-label="Close search" onClick={onClose}><Close /></button>
      </div>
      <div class="search-list">
        <button class="search-row" onClick={async () => {
          const ll = myLocation.value ?? (await locate());
          if (ll) onPick({ ll, label: "My location" });
          else setError("Couldn't get your location. Allow location access, or pick on the map.");
        }}>
          <Locate /> <span><strong>My location</strong></span>
        </button>
        <button class="search-row" onClick={onMap}>
          <Pin /> <span><strong>Pick on the map</strong><small>Tap anywhere on the map</small></span>
        </button>
        {error && <p class="search-error" role="alert">{error}</p>}
        {!error && places?.length === 0 && <p class="search-none">No places found. Try a shorter name or a postal code.</p>}
        {places?.map((p) => (
          <button key={`${p.lat},${p.lon}`} class="search-row" onClick={() => onPick({ ll: [p.lon, p.lat], label: p.name })}>
            <Search size={18} />
            <span><strong>{p.name}</strong><small>{p.address}{p.postal ? ` · ${p.postal}` : ""}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}
