export interface HideProps {
  on: boolean;
  onChange: (on: boolean) => void;
  /** Metres cut from the start, once worked out. */
  metres: number;
  /** The end is cut as well: the ride comes back there. */
  both: boolean;
  /** Why it was on to begin with, if it was. */
  why: string | null;
  disabled?: boolean;
}

/** One switch for everything in the "With anyone" group. The whole row is the target. */
export function HideStart({ on, onChange, metres, both, why, disabled }: HideProps) {
  const about = metres ? ` about ${Math.max(50, Math.round(metres / 50) * 50)} m` : " a little";
  const text = on ? `${why ? `On because ${why}. ` : ""}${both ? `Leaves out${about} at each end.` : `Begins${about} along the route.`}` : "People can see exactly where you start.";
  return (
    <button type="button" class="hide-row" role="switch" aria-checked={on} aria-label="Hide exact start" aria-describedby="hide-note" disabled={disabled} onClick={() => onChange(!on)}>
      <span class="hide-text"><strong>Hide exact start</strong><span class="muted" id="hide-note">{text}</span></span>
      <span class="hide-switch" aria-hidden="true" />
    </button>
  );
}
