import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { Back, Share } from "../components/Icons.tsx";
import { saveFile, sendFile } from "../gpxExport.ts";
import { showToast } from "../state.ts";
import { HideStart, type HideProps } from "./HideStart.tsx";
import { ImageIcon } from "./icons.tsx";
import { STYLES, type Style } from "./picture.ts";
import { caption, kmLabel, timeLabel, type ShareRoute } from "./shareRoute.ts";
import type { Pictures } from "./usePictures.ts";

const NOTE: Record<Style, string> = { a: "Shows the way", b: "Stop by stop", c: "An invitation" };
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Whether this phone can share a picture straight to a chat. */
const canShare = (file: File) => !!navigator.canShare?.({ files: [file] });

export function SharePicture({ route, pictures, retry, style, onStyle, hide, onBack }: {
  route: ShareRoute | null; pictures: Pictures; retry: (s: Style) => void;
  style: Style; onStyle: (s: Style) => void; hide: HideProps; onBack: () => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  /** Until then the strip is moving because of a tap, not a swipe. */
  const settling = useRef(0);
  const current = pictures[style];
  const ready = current && current !== "failed" ? current : null;

  const show = (s: Style, smooth: boolean) => {
    const el = strip.current, slide = el?.querySelector<HTMLElement>(`[data-style=${s}]`);
    if (!el || !slide) return;
    settling.current = performance.now() + (smooth ? 600 : 100);
    el.scrollTo({ left: slide.offsetLeft - (el.clientWidth - slide.offsetWidth) / 2, behavior: smooth ? "smooth" : "auto" });
  };
  useLayoutEffect(() => show(style, false), []);
  useEffect(() => {
    const again = () => show(style, false);
    addEventListener("resize", again);
    return () => removeEventListener("resize", again);
  }, [style]);

  const choose = (s: Style) => { onStyle(s); show(s, !calm()); };
  const onScroll = () => {
    const el = strip.current;
    if (!el || performance.now() < settling.current) return;
    const mid = el.scrollLeft + el.clientWidth / 2;
    const slides = [...el.querySelectorAll<HTMLElement>("[data-style]")];
    const off = (s: HTMLElement) => Math.abs(s.offsetLeft + s.offsetWidth / 2 - mid);
    const id = slides.sort((a, b) => off(a) - off(b))[0].dataset.style as Style;
    if (id !== style) onStyle(id);
  };
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = STYLES[(STYLES.findIndex((s) => s.id === style) + step + STYLES.length) % STYLES.length].id;
    choose(next);
    tabs.current?.querySelector<HTMLElement>(`#tab-${next}`)?.focus();
  };

  // Nothing may come between the tap and share(), so the file is already there.
  const share = async () => {
    if (!ready || !route) return;
    if (await sendFile(ready.file, caption(route)) === "saved") showToast("Picture saved to your downloads");
  };
  const alt = (name: string) => (route ? `${name} picture: ${route.title}, ${kmLabel(route.distanceM)}, ${timeLabel(route.timeS)}` : name);
  const files = ready ? canShare(ready.file) : !!navigator.canShare;

  return (
    <div class="share-picture">
      <div class="search-head">
        <button class="icon-btn" aria-label="Back to Share route" onClick={onBack}><Back /></button>
        <h2 class="lg grow share-title">Share picture</h2>
      </div>
      <div class="pic-strip" ref={strip} onScroll={onScroll}>
        {STYLES.map(({ id, name, h }) => {
          const p = pictures[id];
          return (
            <div key={id} class={`pic-slide pic-${id}`} data-style={id} id={`panel-${id}`} role="tabpanel" aria-labelledby={`tab-${id}`} aria-hidden={id !== style}
              onClick={() => id !== style && choose(id)}>
              {p && p !== "failed" ? <img src={p.url} width={1080} height={h} alt={alt(name)} draggable={false} />
                : <div class="pic-wait" style={{ aspectRatio: `1080 / ${h}` }}>
                  {p === "failed" ? <><span>Couldn't make this picture</span><button class="btn secondary sm" onClick={() => retry(id)}>Try again</button></> : <span class="pic-pulse">Making the picture…</span>}
                </div>}
            </div>
          );
        })}
      </div>
      <div class="pic-foot">
        <div class="segmented" role="tablist" aria-label="Picture style" ref={tabs} onKeyDown={onKey}>
          {STYLES.map(({ id, name }) => (
            <button key={id} id={`tab-${id}`} role="tab" class={id === style ? "seg active" : "seg"} aria-selected={id === style} aria-controls={`panel-${id}`}
              tabIndex={id === style ? 0 : -1} onClick={() => choose(id)}>
              <span class="seg-title">{name}</span><span class="seg-sub">{NOTE[id]}</span>
            </button>
          ))}
        </div>
        <div class="share-card"><HideStart {...hide} /></div>
        {files
          ? <button class="btn primary" disabled={!ready} aria-busy={!ready} onClick={share}><Share /> {ready ? "Share" : current === "failed" ? "No picture yet" : "Making the picture…"}</button>
          : <button class="btn primary" disabled={!ready} aria-busy={!ready} onClick={() => { if (ready) { saveFile(ready.file); showToast("Picture saved to your downloads"); } }}><ImageIcon /> Save image</button>}
      </div>
      <span class="sr" role="status">{ready ? "Picture ready" : ""}</span>
    </div>
  );
}
