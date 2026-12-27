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
