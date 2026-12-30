import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, type CrewSummary } from "../api.ts";
import { GPX_SAVED, gpxFile, sendFile } from "../gpxExport.ts";
import { closeBasemap } from "../share/basemap.ts";
import { HideStart, type HideProps } from "../share/HideStart.tsx";
import { FileIcon, Outward } from "../share/icons.tsx";
import { appleLink, googleLink, leftOutText, type MapLink } from "../share/mapLinks.ts";
import { caption, fileName, hideByDefault, kmLabel, placeCount, shareGpx, shareRoute, timeLabel, type ShareSource } from "../share/shareRoute.ts";
import { SharePicture } from "../share/SharePicture.tsx";
import { areasOf, type Areas } from "../share/source.ts";
import { loadStyle, saveStyle, usePictures } from "../share/usePictures.ts";
import { me, refreshMe, screen, showToast } from "../state.ts";
import { Close, Pin, Share, TabCrew } from "./Icons.tsx";
import "../share/share.css";

/**
 * One place to share a route. With anyone: a picture, links to Google and Apple Maps, and a route file, all made from
 * the same shared version of the route. With your crew: the route itself, a group ride with a date, or a Kayuh link.
 */
export function ShareSheet({ name, summary, routeId, load, onGroupRide, onClose }: {
  name: string;
  summary: string;
  /** The saved route's id, saving it first if needed. */
  routeId: () => Promise<string>;
  /** The full route: at hand in the planner, planned again for a saved one. */
  load: () => Promise<ShareSource>;
  onGroupRide?: () => void;
  onClose: () => void;
}) {
  const [src, setSrc] = useState<ShareSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hide, setHide] = useState(false);
  const [areas, setAreas] = useState<Areas | null>(null);
  const [style, setStyle] = useState(loadStyle);
  const [picking, setPicking] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const start = () => {
    setError(null);
    load().then(async (s) => {
      const near = await areasOf(s);
      setAreas(near);
      setHide(hideByDefault(s));
      setSrc(s);
    }).catch((e) => setError(e instanceof Error && e.message ? e.message : "Couldn't get this route ready to share."));
  };
  useEffect(() => { start(); return closeBasemap; }, []);

  const route = useMemo(() => (src ? shareRoute(src, { hide, startArea: areas?.start, endArea: areas?.end }) : null), [src, hide, areas]);
  const links = useMemo(() => (route ? { google: googleLink(route), apple: appleLink(route) } : null), [route]);
  const { pictures, retry } = usePictures(route, style, picking);
  const choose = (s: typeof style) => { setStyle(s); saveStyle(s); };

  const byDefault = src ? hideByDefault(src) : false;
  const label = src?.points[0]?.label ?? "";
  const hideProps: HideProps = {
    on: hide, onChange: setHide, disabled: !src, metres: route?.hiddenM ?? 0, both: !!route?.end.hidden,
    why: !byDefault ? null : /my location/i.test(label) ? "you start from My location"
      : /my location/i.test(src?.points[src.points.length - 1]?.label ?? "") ? "you finish at My location" : "your start has no name",
  };

  // Keyboard: Tab stays inside, Escape goes back one step, and focus returns to what opened it.
  const layer = useRef(picking);
  layer.current = picking;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const key = (e: KeyboardEvent) => {
      if (document.querySelector(".confirm-scrim")) return;
      if (e.key === "Escape") { e.stopPropagation(); return layer.current ? setPicking(false) : onClose(); }
      if (e.key !== "Tab" || !box.current) return;
      const all = [...box.current.querySelectorAll<HTMLElement>("button, a[href], input")].filter((x) => x.tabIndex >= 0 && !(x as HTMLButtonElement).disabled && x.offsetParent);
      const first = all[0], last = all[all.length - 1], at = document.activeElement;
      if (e.shiftKey ? at === first || !box.current.contains(at) : at === last || !box.current.contains(at)) { e.preventDefault(); (e.shiftKey ? last : first)?.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  const opened = useRef(false);
  useEffect(() => {
    // Into the picture view and back out, focus goes to where the rider was.
    const to = picking ? ".share-picture .icon-btn" : opened.current ? ".open-picture" : ".share-main .icon-btn";
    box.current?.querySelector<HTMLElement>(to)?.focus({ preventScroll: true });
    if (picking) opened.current = true;
  }, [picking]);

  const gpx = async () => {
    if (!route) return;
    if (await sendFile(gpxFile(shareGpx(route), fileName(route, "gpx"))) === "saved") showToast(GPX_SAVED);
  };

  const thumb = pictures[style];
  const facts = route ? [kmLabel(route.distanceM), timeLabel(route.timeS), placeCount(route)].filter(Boolean).join(", ") : "";
  return (
    <div class="sheet-full share-sheet" role="dialog" aria-modal="true" aria-label={picking ? "Share picture" : "Share route"} ref={box}>
      {picking && <SharePicture route={route} pictures={pictures} retry={retry} style={style} onStyle={choose} hide={hideProps} onBack={() => setPicking(false)} />}
      <div class="share-main" hidden={picking}>
        <div class="search-head">
          <h2 class="lg grow share-title">Share route</h2>
          <button class="icon-btn" aria-label="Close" onClick={onClose}><Close /></button>
        </div>
        <div class="form-body">
          <section class="share-group" aria-labelledby="with-anyone">
            <div class="share-head"><h3 id="with-anyone">With anyone</h3><span class="muted">They don't need Kayuh</span></div>
            {error ? (
              <div class="share-card share-error" role="alert"><p>{error}</p><button class="btn secondary sm" onClick={start}>Try again</button></div>
            ) : (
              <div class="share-card" aria-busy={!route}>
                <div class="share-top">
                  <button class={`share-thumb thumb-${style}`} aria-label="Preview the picture" tabIndex={-1} disabled={!route} onClick={() => setPicking(true)}>
                    {thumb && thumb !== "failed" ? <img src={thumb.url} alt="" draggable={false} /> : <span class="pic-pulse" />}
                  </button>
                  <div class="share-what">
                    <strong>{route?.title ?? (/my location/i.test(name) ? "Your route" : name)}</strong>
                    <span class="muted" role="status">{route ? facts : "Getting your route ready…"}</span>
                    <button class="btn primary sm open-picture" disabled={!route} onClick={() => setPicking(true)}><Share /> Share picture</button>
                  </div>
                </div>
                <MapRow app="Google Maps" link={links?.google} text={route ? caption(route) : ""} />
                <MapRow app="Apple Maps" link={links?.apple} text={route ? caption(route) : ""} note="Needs iOS 18.4 or later" />
                <button class="share-line" disabled={!route} onClick={gpx}>
                  <FileIcon /><span class="share-label"><strong>Route file (GPX)</strong><span class="muted">For a watch (Huawei Health, Zepp) or another app</span></span><Share size={18} />
                </button>
                <HideStart {...hideProps} />
              </div>
            )}
            {!error && <p class="muted share-note">Map apps go by your stops but may choose a different path. The picture and the route file show the way Kayuh planned.</p>}
          </section>
          <CrewShare name={name} summary={summary} routeId={routeId} onGroupRide={onGroupRide} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}

/** Opens the route in a maps app, with a small button to send the same link to someone. */
function MapRow({ app, link, text, note }: { app: string; link?: MapLink; text: string; note?: string }) {
  const out = link && leftOutText(link);
  const send = async () => {
    if (!link) return;
    try {
      if (navigator.share) return void await navigator.share({ text: `${text} Open in ${app}:`, url: link.url });
      await navigator.clipboard.writeText(link.url);
      showToast(`${app} link copied`);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) showToast(`Couldn't share the ${app} link`);
    }
  };
  const id = app.split(" ")[0].toLowerCase();
  return (
    <div class="share-map">
      {/* A plain link: a real tap on it is what lets an installed iPhone app hand over to another app. */}
      <a class="share-line" href={link?.url} target="_blank" rel="noopener noreferrer" aria-disabled={!link} aria-describedby={out || note ? `${id}-note` : undefined}>
        <Pin size={20} />
        <span class="share-label"><strong>Open in {app}</strong>{(out || note) && <span class={out ? "warn-text" : "muted"} id={`${id}-note`}>{out || note}</span>}</span>
        <Outward />
      </a>
      <button class="icon-btn" aria-label={`Send the ${app} link`} disabled={!link} onClick={send}><Share size={18} /></button>
    </div>
  );
}

function CrewShare({ name, summary, routeId, onGroupRide, onClose }: { name: string; summary: string; routeId: () => Promise<string>; onGroupRide?: () => void; onClose: () => void }) {
  const [crews, setCrews] = useState<CrewSummary[] | null>(null);
  const [note, setNote] = useState("");
  const [done, setDone] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const signedIn = me.value?.signedIn;

  useEffect(() => {
    if (!me.value) refreshMe();
    api.crews().then(setCrews).catch(() => setCrews([]));
  }, []);

  const toCrew = async (c: CrewSummary) => {
    setBusy(c.id);
    try {
      await api.shareRouteToCrew(c.id, await routeId(), note.trim() || undefined);
      setDone(new Set(done).add(c.id));
      showToast(`Shared with ${c.name}`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Couldn't share this route");
    } finally {
      setBusy(null);
    }
  };

  const asLink = async () => {
    setBusy("link");
    try {
      const { token } = await api.shareRoute(await routeId());
      const url = `${location.origin}/r/${token}`;
      if (navigator.share) await navigator.share({ title: "Kayuh route", text: `${name}: ${summary}`, url }).catch(() => {});
      else {
        await navigator.clipboard?.writeText(url);
        showToast("Share link copied");
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Couldn't make a link");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section class="share-group" aria-labelledby="with-crew">
      <div class="share-head"><h3 id="with-crew">With your crew</h3><span class="muted">Shares the whole route, exact start included</span></div>
      {signedIn === false && (
        <div class="banner info">Sign in to share with friends. <button class="link-btn" onClick={() => { onClose(); screen.value = "crew"; }}>Open Crew</button></div>
      )}
      {signedIn && crews?.length === 0 && (
        <div class="banner info">You're not in a crew yet. <button class="link-btn" onClick={() => { onClose(); screen.value = "crew"; }}>Start one</button></div>
      )}
      {!!crews?.length && (
        <>
          <label class="field"><span>Note (optional)</span>
            <input maxLength={200} value={note} placeholder="Sunset ride, anyone?" onInput={(e) => setNote((e.target as HTMLInputElement).value)} />
          </label>
          <ul class="list">
            {crews.map((c) => (
              <li key={c.id} class="list-card share-row">
                <span class="avatar"><TabCrew /></span>
                <span class="list-main"><strong>{c.name}</strong><span class="muted small">{c.members} member{c.members === 1 ? "" : "s"}</span></span>
                <button class="btn secondary sm" aria-label={`${done.has(c.id) ? "Shared" : "Share"} with ${c.name}`} disabled={busy === c.id} onClick={() => toCrew(c)}>
                  {done.has(c.id) ? "Shared ✓" : busy === c.id ? "Sharing…" : "Share"}
                </button>
              </li>
            ))}
          </ul>
          <p class="muted small">It shows under Shared routes on the crew page, where anyone in the crew can open it in the planner.</p>
        </>
      )}
      {onGroupRide && <button class="btn secondary" onClick={onGroupRide}>Plan a group ride with a date</button>}
      <button class="btn secondary" disabled={busy === "link"} onClick={asLink}><Share size={18} /> Send a Kayuh link</button>
      <p class="muted small">For WhatsApp or Telegram. Only friends who can sign in to Kayuh can open it.</p>
    </section>
  );
}
