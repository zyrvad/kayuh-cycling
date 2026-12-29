/**
 * Screen size, in one place. CSS sizes full-screen layers with --app-h (set in index.html); this file covers what
 * CSS alone can't know: the real app height for JS layout, and how much of it the on-screen keyboard covers.
 */

/** Height the app actually fills, in px. Use this instead of window.innerHeight, which can be short on installed iPhones. */
export function appHeight(): number {
  return document.querySelector<HTMLElement>(".app")?.clientHeight || window.innerHeight;
}

const KEYBOARD_MIN = 120; // smaller differences are toolbars, not a keyboard

/** Keeps --kb (px of the app hidden behind the keyboard) up to date, so lists can scroll clear of it. */
export function watchKeyboard(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  let last = -1;
  const update = () => {
    const covered = vv.scale > 1.01 ? 0 : appHeight() - (vv.height + vv.offsetTop);
    const kb = covered > KEYBOARD_MIN ? Math.round(covered) : 0;
    if (kb !== last) document.documentElement.style.setProperty("--kb", `${(last = kb)}px`);
  };
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
}

/** Room to leave around a planned route: under the stop list, and above the panel (which is `lowered` while a row waits for a tap). */
export function planPadding(lowered: boolean) {
  const h = appHeight();
  const top = Math.round(document.querySelector(".plan-top .plan-head")?.getBoundingClientRect().bottom ?? 170) + 24;
  // On a small phone the list and the panel nearly meet: always leave the map something to fit the route in.
  return { top: lowered ? top + 34 : top, bottom: Math.max(0, Math.min(lowered ? 190 : Math.round(h * 0.55), h - top - 60)), left: 40, right: 40 };
}
