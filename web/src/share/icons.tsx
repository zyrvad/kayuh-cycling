/** Icons only the share sheet uses, in the style of components/Icons.tsx. */
const icon = (d: string, size: number) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={d} /></svg>
);
export const FileIcon = () => icon("M6 3h8l4 4v14H6zM14 3v4h4M9 13h6M9 17h6", 20);
export const Outward = () => icon("M7 17L17 7M9 7h8v8", 18);
export const ImageIcon = () => icon("M4 5h16v14H4zM4 16l4.5-4.5 4 4L15 13l5 5M15.5 9h.01", 20);
