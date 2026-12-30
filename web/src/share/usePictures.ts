import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { drawPicture, STYLES, type Style } from "./picture.ts";
import { fileName, type ShareRoute } from "./shareRoute.ts";

export interface Picture { url: string; file: File }
/** Missing while it is being drawn. */
export type Pictures = Partial<Record<Style, Picture | "failed">>;

/** The pictures of a route: the chosen style first, then the others if `all` are wanted. Ready before Share is tapped, as iPhones need. */
export function usePictures(route: ShareRoute | null, style: Style, all: boolean) {
  const [state, setState] = useState<{ of: ShareRoute | null; list: Pictures }>({ of: null, list: {} });
  const [round, setRound] = useState(0);
  const busy = useRef(new Set<Style>());
  const live = useRef(route);
  live.current = route;
  const urls = useRef<string[]>([]);
  const list = state.of === route ? state.list : {};

  // Another route, or the same one with its start shown or hidden: begin again.
  useEffect(() => {
    busy.current.clear();
    return () => { urls.current.forEach(URL.revokeObjectURL); urls.current = []; };
  }, [route]);

  useEffect(() => {
    if (!route) return;
    for (const { id, name } of [...STYLES].sort((a, b) => Number(b.id === style) - Number(a.id === style))) {
      if ((!all && id !== style) || list[id] || busy.current.has(id)) continue;
      busy.current.add(id);
      const put = (p: Picture | "failed") => setState((s) => ({ of: route, list: { ...(s.of === route ? s.list : {}), [id]: p } }));
      drawPicture(route, id).then((blob) => {
        if (live.current !== route) return;
        const url = URL.createObjectURL(blob);
        urls.current.push(url);
        put({ url, file: new File([blob], fileName(route, "png", name.toLowerCase()), { type: "image/png" }) });
      }).catch(() => { if (live.current === route) put("failed"); });
    }
  }, [route, style, all, round]);
  useEffect(() => () => { live.current = null; }, []);

  const retry = (id: Style) => {
    busy.current.delete(id);
    setState((s) => { const { [id]: _, ...rest } = s.list; return { ...s, list: rest }; });
    setRound((n) => n + 1);
  };
  return useMemo(() => ({ pictures: list, retry }), [state, route]);
}

const KEY = "kayuh.shareStyle";
export function loadStyle(): Style {
  try { const s = localStorage.getItem(KEY); return STYLES.some((x) => x.id === s) ? (s as Style) : "a"; } catch { return "a"; }
}
export function saveStyle(s: Style) {
  try { localStorage.setItem(KEY, s); } catch { /* this time only */ }
}
