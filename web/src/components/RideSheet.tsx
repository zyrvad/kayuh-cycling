/** The dialogs used while riding (and for unfinished trips): big targets, few words, safe against a tap that was meant for the screen behind. */
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import "./route-card.css";
import "./ride-extras.css";

/** Taps this soon after a dialog appears were meant for what was there before. */
const SETTLE_MS = 400;

/** `onClose` missing: the rider has to choose. Give each question its own `key`, so it settles again. */
export function RideSheet({ title, text, onClose, children }: { title: string; text?: ComponentChildren; onClose?: () => void; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  const shownAt = useRef(Date.now());
  const close = useRef(onClose);
  close.current = onClose;
  const early = () => Date.now() - shownAt.current < SETTLE_MS;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      // Something else is on top (an "are you sure?").
      if (document.querySelector(".confirm")) return;
      if (e.key === "Escape") return close.current?.();
      if (e.key !== "Tab" || !box.current) return;
      const bs = [...box.current.querySelectorAll<HTMLElement>("button:not(:disabled)")];
      if (!bs.length) return;
      e.preventDefault();
      const at = bs.indexOf(document.activeElement as HTMLElement);
      bs[(at + (e.shiftKey ? -1 : 1) + bs.length) % bs.length]?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  return (
    <div class="rc-scrim ride-scrim" onClick={(e) => { if (e.target === e.currentTarget && !early()) onClose?.(); }}>
      <div ref={box} class="rc-menu ride-sheet" role="dialog" aria-modal="true" aria-labelledby="ride-sheet-title" tabIndex={-1}
        onClickCapture={(e) => { if (early()) { e.stopPropagation(); e.preventDefault(); } }}>
        <h3 id="ride-sheet-title">{title}</h3>
        {text && <div class="ride-sheet-text">{text}</div>}
        {children}
      </div>
    </div>
  );
}

/** One of the answers: what it is, and one line on what it does. */
export function Choice({ title, text, primary, disabled, onClick }: { title: string; text: string; primary?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" class={primary ? "ride-choice primary" : "ride-choice"} disabled={disabled} onClick={onClick}>
      <b>{title}</b><span>{text}</span>
    </button>
  );
}
