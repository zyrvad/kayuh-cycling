/**
 * In-app "are you sure?" sheet, used instead of the browser's confirm(). Same look as the card menus.
 *
 *   if (!(await askConfirm({ title: "Delete goal?", text: "...", action: "Delete goal" }))) return;
 *
 * App renders <ConfirmLayer /> once; anything can ask.
 */
import { signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import "./route-card.css";
import "./confirm.css";

export interface Ask {
  title: string;
  text?: string;
  /** Label of the button that goes ahead: say what it does, in 1-3 words. */
  action: string;
  /** Label of the way out (default "Cancel"). */
  cancel?: string;
}

const asking = signal<(Ask & { answer: (ok: boolean) => void }) | null>(null);

/** Resolves true if the rider goes ahead, false if they cancel, tap outside or press Escape. */
export function askConfirm(ask: Ask): Promise<boolean> {
  asking.value?.answer(false);
  return new Promise((resolve) => {
    asking.value = { ...ask, answer: (ok) => { asking.value = null; resolve(ok); } };
  });
}

export function ConfirmLayer() {
  const a = asking.value;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!a) return;
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return a.answer(false);
      if (e.key !== "Tab" || !box.current) return;
      // Two buttons: Tab goes round between them, never out to the screen behind.
      const bs = [...box.current.querySelectorAll<HTMLElement>("button")];
      e.preventDefault();
      bs[(bs.indexOf(document.activeElement as HTMLElement) + 1) % bs.length]?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, [a]);
  if (!a) return null;
  return (
    <div class="rc-scrim confirm-scrim" onClick={() => a.answer(false)}>
      <div ref={box} class="rc-menu confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby={a.text ? "confirm-text" : undefined}
        onClick={(e) => e.stopPropagation()}>
        <h3 id="confirm-title">{a.title}</h3>
        {a.text && <p id="confirm-text">{a.text}</p>}
        <div class="confirm-row">
          <button type="button" class="btn secondary sm" onClick={() => a.answer(false)}>{a.cancel ?? "Cancel"}</button>
          <button type="button" class="btn destructive sm" onClick={() => a.answer(true)}>{a.action}</button>
        </div>
      </div>
    </div>
  );
}
