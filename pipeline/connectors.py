"""Named park connectors for the app: web/public/data/connectors.json.

Usage: .venv/bin/python pipeline/connectors.py   (after build.py; reads its output, changes nothing else)

Inputs
  data/raw/gov/park_connector_loop.geojson   NParks names and loops (indicative geometry)
  data/build/network.geojson                 Kayuh's rideable paths, split at junctions
  data/raw/msb-latest.osm.pbf                rivers and canals, so a match never jumps the water

The NParks line is sometimes drawn well off the path. A first pass takes paths within NEAR_M of it.
A second pass looks only at the stretches still unmatched, out to WIDE_M, and takes a path only if
OSM gives it the connector's own name, or it is a park connector tier path running parallel for
for MIN_PARALLEL_M with nothing rideable closer and no other connector's line nearer. Never across water.
A connector still under LOW_MATCH has its pieces joined along paths of its own name, up to
NAMED_JOIN_M, even where the line bulges away (the line there still counts as unmatched).
A further path that rides over ground an earlier one covers, for SHARED_M or more, is cut there,
so no stretch is listed (or counted in lengthM) twice.

Marks are places along a path that make good ends for a section: stations (pois.json), named
bridges, crossings with named streets, meetings with other connectors, parks and hawker centres
(OSM, pois.json). Names are taken from the data as they are.

Format (version 1)
  {"version": 1, "built": "YYYY-MM-DD", "precision": 5,
   "loops": [{"id": "north-eastern-riverine", "name": "North Eastern Riverine Loop"}],
   "connectors": [{
      "id": "punggol-waterway",       slug of the name: stable across rebuilds
      "name": "Punggol Waterway",
      "loops": ["north-eastern-riverine"],
      "lengthM": 4200,                sum of the paths (two banks both count): not a riding distance
      "matched": 0.93,                share of the NParks line with a path (offset ones included)
      "bbox": [west, south, east, north],
      "paths": [{"m": 2500, "line": "...",       longest first, each rideable end to end
                 "marks": [{"m": 0, "name": "Jewel Bridge"}]}]
   }]}
  "line" is a Google encoded polyline at precision 5 (latitude, longitude). The geometry is that
  of the rideable paths, never the government line. Unmatched stretches are left out.
  Direction is not meaningful: the router takes a line in either order.
  A path's "m" is the length of its line; a mark's "m" is measured along it from the first point.
  Marks are in order, at least MARK_GAP_M apart, and may be empty.
"""
import heapq
import json
import math
import re
import time
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np
import osmium
import shapely
from pyproj import Transformer

ROOT = Path(__file__).resolve().parent.parent
GOV = ROOT / "data" / "raw" / "gov" / "park_connector_loop.geojson"
NETWORK = ROOT / "data" / "build" / "network.geojson"
OUT = ROOT / "web" / "public" / "data" / "connectors.json"
DOC = ROOT / "docs" / "DATA.md"
PBF = ROOT / "data" / "raw" / "msb-latest.osm.pbf"

NEAR_M = 15          # a path belongs to a connector if most of it is this close to the NParks line
NEAR_FRACTION = 0.6
MATCHED_M = 20       # NParks line counts as matched if a chosen path is this close
WIDE_M = 60          # second pass: how far off an offset NParks line may be
MIN_PARALLEL_M = 150 # second pass: shortest run of unnamed path worth believing
PARALLEL_DEG = 30
SAME_M = 25          # a second path this close to a chosen one adds nothing (the other pavement)
BRIDGE_M = 150       # longest gap joined through other rideable paths
NAMED_JOIN_M = 1500  # longest join along the connector's own named path, where the line strays
LOW_MATCH = 0.8      # ... tried only for connectors matched less than this
MIN_EXTRA_M = 200    # a further path must add at least this much
MIN_PATH_M = 50
SHARED_M = 100       # a further path is cut where it repeats earlier ground for this long
MARK_GAP_M = 200     # least distance between two marks
MINOR_GAP_M = 400    # ... and around a park, hawker centre or expressway
END_M = 150          # a place this close to an end of a path names that end
POIS = ROOT / "web" / "public" / "data" / "pois.json"
SIMPLIFY_M = 3
TIER_WEIGHT = [1.0, 1.1, 1.2, 1.5]
MARKER = "## Named park connectors"

to_svy21 = Transformer.from_crs("EPSG:4326", "EPSG:3414", always_xy=True)

LOOP_ALIASES = {"Urban Central Loop": "Central Urban Loop"}  # 1 km of Adam PC: checked below

# Spellings and truncations in the source that are not covered by the general rules.
NAME_FIXES = {
    "Chua Chu Kang North Park Connector": "Choa Chu Kang North Park Connector",
    "Interim Round Island Route - Jalan Kayu/Sengkang West Wat to Seng":
        "Interim Round Island Route (Jalan Kayu / Sengkang West)",
    "Sengkang Riverside Park Bridge": "Sengkang Riverside Park",
}


def clean_name(raw: str) -> str:
    name = raw.strip().splitlines()[0]
    name = re.sub(r"\s+", " ", name).strip()
    for pattern, word in ((r"\bPC\b", "Park Connector"), (r"\bRIR\b", "Round Island Route"),
                          (r"\bSg\b", "Sungei"), (r"\bRes\b", "Reservoir"), (r"\bbtwn\b", "between"),
                          (r"\(opp bank\)|\(Opposite Bank\)", "(opposite bank)")):
        name = re.sub(pattern, word, name)
    # "(KJE - Brickland Rd)" and "(KJE to Brickland Rd)" are the same stretch.
    name = re.sub(r"\(([^)]*?) - ([^)]*)\)", r"(\1 to \2)", name)
    # "Pasir Ris Park 3" is a piece of Pasir Ris Park, not another place.
    name = re.sub(r"(\bPark) \d$", r"\1", name)
    # "X Park Connector (opposite bank)" reads the same whichever side the suffix was on.
    name = re.sub(r"^(.*) \(opposite bank\) Park Connector$", r"\1 Park Connector (opposite bank)", name)
    return NAME_FIXES.get(name, name)


def name_key(name: str) -> str:
    """For comparing OSM path names: "Woodlands (Ave 2)" is "Woodlands Ave 2", "Woods" is "Wood"."""
    return re.sub(r"[^a-z0-9]", "", name.lower().replace("woods", "wood"))


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def encode(coords) -> str:
    """Google encoded polyline, precision 5, from (lon, lat) pairs."""
    out, plat, plon = [], 0, 0
    for lon, lat in coords:
        ilat, ilon = round(lat * 1e5), round(lon * 1e5)
        for d in (ilat - plat, ilon - plon):
            v = ~(d << 1) if d < 0 else d << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return "".join(out)


def decode(text):
    """Inverse of encode(): (lon, lat) pairs."""
    out, i, lat, lon = [], 0, 0, 0
    while i < len(text):
        for axis in (0, 1):
            shift = v = 0
            while True:
                b = ord(text[i]) - 63
                i += 1
                v |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            d = ~(v >> 1) if v & 1 else v >> 1
            lat, lon = (lat + d, lon) if axis == 0 else (lat, lon + d)
        out.append((lon / 1e5, lat / 1e5))
    return out


class Network:
    def __init__(self, features=None):
        features = features or json.loads(NETWORK.read_text())["features"]
        self.tier = [f["properties"]["t"] for f in features]
        self.name = [clean_name(n) if (n := f["properties"].get("n", "").strip()) else "" for f in features]
        self.ll = [f["geometry"]["coordinates"] for f in features]
        flat = np.array([p for line in self.ll for p in line])
        x, y = to_svy21.transform(flat[:, 0], flat[:, 1])
        owner = np.repeat(np.arange(len(self.ll)), [len(line) for line in self.ll])
        self.lines = shapely.linestrings(np.column_stack([x, y]), indices=owner)
        self.length = shapely.length(self.lines)
        self.weight = self.length * np.array([TIER_WEIGHT[f["properties"]["t"]] for f in features])
        self.ends = [(tuple(line[0]), tuple(line[-1])) for line in self.ll]
        self.adj = defaultdict(list)
        for e, (a, b) in enumerate(self.ends):
            self.adj[a].append((b, e))
            self.adj[b].append((a, e))
        self.tree = shapely.STRtree(self.lines)
        self._samples = {}

    def samples(self, e):
        if e not in self._samples:
            n = max(2, int(self.length[e] / 8) + 1)
            self._samples[e] = shapely.line_interpolate_point(self.lines[e], np.linspace(0, self.length[e], n))
        return self._samples[e]


def components(net, edges):
    parent = {}

    def find(n):
        parent.setdefault(n, n)
        while parent[n] != n:
            parent[n] = parent[parent[n]]
            n = parent[n]
        return n

    for e in edges:
        a, b = net.ends[e]
        parent[find(a)] = find(b)
    groups = defaultdict(set)
    for n in list(parent):
        groups[find(n)].add(n)
    return list(groups.values()), find


def bridge(net, edges, limit=BRIDGE_M, own=None):
    """Join pieces of a connector through other rideable paths where the gap is short.
    With `own` (a name key), join only along paths that OSM names after the connector."""
    edges = set(edges)
    while True:
        groups, find = components(net, edges)
        if len(groups) < 2:
            return edges
        added = False
        for group in sorted(groups, key=len):
            home = find(next(iter(group)))
            if any(find(n) != home for n in group):
                continue  # already merged in this pass
            dist = {n: 0.0 for n in group}
            back = {}
            heap = [(0.0, n) for n in group]
            heapq.heapify(heap)
            mine = {n for e in edges for n in net.ends[e]}
            while heap:
                d, u = heapq.heappop(heap)
                if d > dist[u]:
                    continue
                if u in mine and find(u) != find(home):
                    while u in back:
                        u, e = back[u]
                        edges.add(e)
                    added = True
                    break
                for v, e in net.adj[u]:
                    if own and name_key(net.name[e]) != own:
                        continue
                    nd = d + net.length[e]
                    if nd <= limit and nd < dist.get(v, math.inf):
                        dist[v] = nd
                        back[v] = (u, e)
                        heapq.heappush(heap, (nd, v))
            if added:
                break  # components changed: recompute
        if not added:
            return edges


def farthest(net, adj, src, gain):
    """Shortest-path tree from src; the node whose path adds the most new length."""
    dist, got, back = {src: 0.0}, {src: 0.0}, {}
    heap, done = [(0.0, src)], set()
    best = src
    while heap:
        d, u = heapq.heappop(heap)
        if u in done:
            continue
        done.add(u)
        if got[u] > got[best]:
            best = u
        for v, e in adj[u]:
            nd = d + net.weight[e]
            if v not in done and nd < dist.get(v, math.inf):
                dist[v] = nd
                got[v] = got[u] + gain[e]
                back[v] = (u, e)
                heapq.heappush(heap, (nd, v))
    return best, got[best], back


def extract_paths(net, edges):
    """Ordered end-to-end paths, each adding ground the earlier ones did not cover."""
    adj = defaultdict(list)
    for e in edges:
        a, b = net.ends[e]
        adj[a].append((b, e))
        adj[b].append((a, e))
    gain = {e: float(net.length[e]) for e in edges}
    paths = []
    while True:
        groups, _ = components(net, [e for e in edges if gain[e] > 0])
        best = (0.0, None)
        for group in groups:
            a, _, _ = farthest(net, adj, min(group), gain)
            b, got, back = farthest(net, adj, a, gain)
            if got > best[0]:
                best = (got, (a, b, back))
        got, found = best
        if not found or got < (MIN_EXTRA_M if paths else MIN_PATH_M):
            return paths
        a, b, back = found
        steps, n = [], b
        while n != a:
            u, e = back[n]
            steps.append((u, n, e))
            n = u
        steps.reverse()
        while steps and gain[steps[0][2]] == 0:
            steps.pop(0)
        while steps and gain[steps[-1][2]] == 0:
            steps.pop()
        paths += [steps] if not paths else new_stretches(net, steps, gain)
        area = shapely.union_all(shapely.buffer(net.lines[[e for _, _, e in steps]], SAME_M, quad_segs=4))
        shapely.prepare(area)
        used = {e for _, _, e in steps}
        for e in edges:
            if gain[e] == 0:
                continue
            gain[e] = 0.0 if e in used else float(net.length[e]) * float(1 - shapely.intersects(area, net.samples(e)).mean())
            if gain[e] < 0.5 * net.length[e]:
                gain[e] = 0.0


def new_stretches(net, steps, gain):
    """A further path without the long runs that earlier paths already cover."""
    pieces, piece, run = [], [], []
    for step in steps:
        if gain[step[2]] == 0:
            run.append(step)
            continue
        if piece and sum(net.length[e] for _, _, e in run) >= SHARED_M:
            pieces.append(piece)
            piece = []
        elif piece:
            piece += run
        piece.append(step)
        run = []
    pieces.append(piece)
    return [p for p in pieces if sum(gain[e] for _, _, e in p) >= SHARED_M]


def path_coords(net, steps):
    out = []
    for u, _, e in steps:
        line = net.ll[e] if tuple(net.ll[e][0]) == u else net.ll[e][::-1]
        out.extend(line if not out else line[1:])
    return [tuple(p) for p in out]


def gov_samples(lines):
    return np.concatenate([
        shapely.line_interpolate_point(line, np.linspace(0, line.length, max(2, int(line.length / 8) + 1)))
        for line in lines])


def projected(pts):
    x, y = to_svy21.transform([p[0] for p in pts], [p[1] for p in pts])
    return list(zip(x, y))


def in_singapore(lon, lat):
    return 103.6 < lon < 104.1 and 1.15 < lat < 1.48


ROAD_PRIORITY = {"motorway": 3, "trunk": 2, "primary": 2, "secondary": 2, "tertiary": 2}


def load_osm():
    """(centrelines of rivers and canals, places for marks as (kind, name, priority, shape)), projected."""
    water, places = [], []
    fp = osmium.FileProcessor(str(PBF)).with_areas().with_filter(
        osmium.filter.KeyFilter("waterway", "highway", "man_made", "leisure"))
    for o in fp:
        t = o.tags
        if o.is_area():
            name = t.get("name", "")
            if t.get("leisure") not in ("park", "nature_reserve") or not good_park(name):
                continue
            polys = []
            for ring in o.outer_rings():
                pts = [(n.lon, n.lat) for n in ring]
                if len(pts) >= 4 and in_singapore(*pts[0]):
                    polys.append(shapely.Polygon(projected(pts)))
            if polys:
                places.append(("park", name, 3, shapely.make_valid(shapely.multipolygons(polys))))
            continue
        if not o.is_way():
            continue
        try:
            pts = [(n.lon, n.lat) for n in o.nodes]
        except osmium.InvalidLocationError:
            continue
        if len(pts) < 2 or not in_singapore(*pts[0]):
            continue
        if t.get("waterway") in ("river", "canal"):
            water.append(shapely.LineString(projected(pts)))
        bridge_name = t.get("bridge:name") or t.get("name", "")
        on_bridge = t.get("man_made") == "bridge" or t.get("bridge") not in (None, "no")
        if on_bridge and re.search(r"\bbridge\b", bridge_name, re.I) and not re.search(r"inside|linkbridge", bridge_name, re.I):
            places.append(("bridge", bridge_name, 1, shapely.LineString(projected(pts))))
        road = ROAD_PRIORITY.get(t.get("highway"))
        if road and t.get("name"):
            places.append(("road", t["name"], road, shapely.LineString(projected(pts))))
    for poi in json.loads(POIS.read_text())["pois"]:
        if poi["k"] not in ("mrt", "hawker") or not poi["n"]:
            continue
        name = poi["n"].strip()
        if poi["k"] == "mrt":
            name += " station"
        elif (m := re.search(r"Blk.*\((.+)\)$", name)):
            name = m[1]
        x, y = to_svy21.transform(poi["lon"], poi["lat"])
        places.append((poi["k"], name, 1 if poi["k"] == "mrt" else 3, shapely.Point(x, y)))
    return water, places


def good_park(name):
    return bool(name) and not re.search(r"playground|fitness|open space|park connector|\bblk\b|\bblock\b|interim", name, re.I)


def positions(line, kind, shape):
    """Metres along `line` where a place is met."""
    if kind in ("mrt", "hawker"):
        return [line.project(shape)] if line.distance(shape) <= (150 if kind == "mrt" else 100) else []
    if kind == "road":
        hit = line.intersection(shape)
        return [line.project(shapely.Point(c)) for c in shapely.get_coordinates(hit)]
    area = shape if kind == "park" else shape.buffer(12)
    out = []
    for part in shapely.get_parts(shapely.line_merge(line.intersection(area))):
        if part.length == 0:
            continue
        a, b = sorted(line.project(shapely.Point(part.coords[i])) for i in (0, -1))
        if kind == "park":
            if part.length >= 50:  # where the path enters or leaves it
                out += [a if a > END_M else b]
        elif kind == "connector":
            out.append(a if a > 0 else b)  # where the two meet
        else:
            out.append((a + b) / 2)
    return out


def base_name(name):
    return name_key(re.sub(r"\(.*?\)", "", name))


def marks(line, own, places, tree):
    """The marks of one path: the ends first, then the best places spaced along it."""
    length, found = line.length, []
    for i in tree.query(line, predicate="dwithin", distance=150):
        kind, name, priority, shape = places[i]
        if base_name(name) == base_name(own) or "interim" in name.lower():
            continue
        found += [(priority, line.distance(shape), round(float(m)), name, kind) for m in positions(line, kind, shape)]
    found.sort()
    chosen = []

    def fits(m, name, priority):
        for om, oname, op in chosen:
            gap = MINOR_GAP_M if 3 in (priority, op) else MARK_GAP_M
            if abs(m - om) < gap or (name == oname and abs(m - om) < 1000):
                return False
        return True

    for end in (0, round(length)):
        near = [f for f in found if abs(f[2] - end) <= END_M]
        for priority, _, m, name, _ in sorted(near, key=lambda f: (f[0], abs(f[2] - end))):
            if fits(m, name, min(priority, 2)):
                chosen.append((m, name, min(priority, 2)))
                break
    for priority, _, m, name, _ in found:
        if fits(m, name, priority):
            chosen.append((m, name, priority))
    out = []
    for m, name, _ in sorted(chosen):
        if not out or out[-1]["name"] != name:
            out.append({"m": m, "name": name})
    return out


def add_marks(connectors, places):
    lines = {(c["id"], i): shapely.LineString(projected(decode(p["line"])))
             for c in connectors for i, p in enumerate(c["paths"])}
    meets = [("connector", c["name"], 2, lines[c["id"], i])
             for c in connectors if "Interim" not in c["name"] for i in range(len(c["paths"]))]
    places = places + meets
    tree = shapely.STRtree([p[3] for p in places])
    for c in connectors:
        for i, p in enumerate(c["paths"]):
            line = lines[c["id"], i]
            p["m"] = round(line.length)
            p["marks"] = marks(line, c["name"], places, tree)
        c["paths"].sort(key=lambda p: -p["m"])
        c["lengthM"] = sum(p["m"] for p in c["paths"])


def headings(line, points):
    """Direction of a line (radians) beside each of the points."""
    at = shapely.line_locate_point(line, points)
    a = shapely.get_coordinates(shapely.line_interpolate_point(line, np.maximum(at - 5, 0)))
    b = shapely.get_coordinates(shapely.line_interpolate_point(line, np.minimum(at + 5, line.length)))
    return np.arctan2(*(b - a).T[::-1])


def parallel(a, b):
    """True where two headings differ by less than PARALLEL_DEG, whichever way each runs."""
    return np.abs(np.cos(a - b)) >= math.cos(math.radians(PARALLEL_DEG))


class Matcher:
    def __init__(self, net, gov, water=()):
        """gov: connector name -> its NParks lines (projected). water: river and canal centrelines."""
        self.net, self.gov = net, gov
        self.water = shapely.STRtree(list(water)) if len(water) else None
        self.gov_lines = [l for ls in gov.values() for l in ls]
        self.gov_names = [n for n, ls in gov.items() for _ in ls]
        self.gov_tree = shapely.STRtree(self.gov_lines)

    def tight(self, name):
        """First pass: paths that mostly lie within NEAR_M of the NParks line."""
        gov = shapely.multilinestrings(self.gov[name])
        shapely.prepare(gov)
        near = self.net.tree.query(gov, predicate="dwithin", distance=NEAR_M)
        edges = [int(e) for e in near
                 if shapely.dwithin(gov, self.net.samples(int(e)), NEAR_M).mean() >= NEAR_FRACTION]
        return bridge(self.net, edges) if edges else set()

    def offset(self, name, taken, paths):
        """Second pass: paths further off, for the stretches the chosen paths leave unmatched."""
        net, lines = self.net, self.gov[name]
        pts = gov_samples(lines)
        missed = ~covered(pts, [path_line(net, p) for p in paths], MATCHED_M)
        if not missed.any():
            return set()
        owner = np.concatenate([np.full(len(gov_samples([l])), i) for i, l in enumerate(lines)])
        heading = np.concatenate([headings(l, gov_samples([l])) for l in lines])
        points = shapely.STRtree(pts)
        others = [l for l, n in zip(self.gov_lines, self.gov_names) if n != name]
        others = shapely.STRtree(others) if others else None
        accepted, named = set(), set()
        own, known = name_key(name), {name_key(n) for n in self.gov}
        for e in map(int, np.unique(net.tree.query(pts[missed], predicate="dwithin", distance=WIDE_M)[1])):
            if e in taken:
                continue
            key = name_key(net.name[e])
            same = key == own
            # Another connector's path, or one that is not a park connector: not ours.
            if not same and (net.tier[e] != 0 or key in known or "parkconnector" in key):
                continue
            s = net.samples(e)
            (si, qi), d = points.query_nearest(s, return_distance=True, all_matches=False)
            q = qi[np.argsort(si)]
            d = d[np.argsort(si)]
            if ((d <= WIDE_M) & missed[q]).mean() < NEAR_FRACTION:
                continue
            if self.water is not None:
                across = shapely.shortest_line(s, pts[q])
                if len(np.unique(self.water.query(across, predicate="intersects")[0])) > 0.2 * len(s):
                    continue
            if same:
                named.add(e)
            else:
                if parallel(headings(net.lines[e], s), heading[q]).mean() < 0.7:
                    continue
                if others is not None:
                    _, dist = others.query_nearest(s, return_distance=True, all_matches=False)
                    if (dist < d - 5).mean() > 0.3:
                        continue
                if self.closer(e, pts[q], d, heading[q]) > 0.3:
                    continue
            accepted.add(e)
        keep = set()
        for group in components(net, accepted)[0]:
            chain = [e for e in accepted if net.ends[e][0] in group]
            if set(chain) & named or sum(net.length[e] for e in chain) >= MIN_PARALLEL_M:
                keep.update(chain)
        return keep

    def closer(self, e, q, d, heading):
        """Share of an edge's samples where some other parallel path is nearer to the NParks line."""
        net = self.net
        i, other = net.tree.query(q, predicate="dwithin", distance=np.maximum(d - 12, 0))
        beaten = set()
        for k, o in zip(i, other):
            if o != e and k not in beaten and parallel(headings(net.lines[o], q[k:k + 1])[0], heading[k]):
                beaten.add(k)
        return len(beaten) / len(q)

    def match(self, name):
        """The paths of a connector, and the edges the second pass added to them."""
        taken = self.tight(name)
        paths = extract_paths(self.net, taken) if taken else []
        extra = self.offset(name, taken, paths)
        edges = taken | extra
        if extra:
            paths = extract_paths(self.net, bridge(self.net, edges))
        if edges and self.matched(name, paths, extra).mean() < LOW_MATCH:
            joined = bridge(self.net, edges, NAMED_JOIN_M, name_key(name))
            if joined != edges:
                paths = extract_paths(self.net, bridge(self.net, joined))
        return paths, extra & {e for p in paths for _, _, e in p}

    def matched(self, name, paths, extra):
        """Per sample of the NParks line: is there a chosen path for it?"""
        pts = gov_samples(self.gov[name])
        hit = covered(pts, [path_line(self.net, p) for p in paths], MATCHED_M)
        return hit | covered(pts, [self.net.lines[e] for e in extra], WIDE_M)


def path_line(net, steps):
    coords = path_coords(net, steps)
    x, y = to_svy21.transform([c[0] for c in coords], [c[1] for c in coords])
    return shapely.LineString(list(zip(x, y)))


def covered(points, lines, distance):
    if not len(lines):
        return np.zeros(len(points), bool)
    return shapely.dwithin(shapely.multilinestrings(list(lines)), points, distance)


def data_md_section(doc: str) -> str:
    """The section this script owns in docs/DATA.md ("" if absent). build.py keeps it on rebuild."""
    return doc[doc.index(MARKER):] if MARKER in doc else ""


def main():
    t0 = time.time()
    features = json.loads(GOV.read_text())["features"]
    groups = defaultdict(lambda: {"lines": [], "loops": set(), "raw": set()})
    loop_lines, aliased, kept = defaultdict(list), [], defaultdict(list)
    for f in features:
        g, p = f.get("geometry"), f["properties"]
        if not g:
            continue
        parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
        lines = []
        for part in parts:
            x, y = to_svy21.transform([c[0] for c in part], [c[1] for c in part])
            if len(part) >= 2:
                lines.append(shapely.LineString(list(zip(x, y))))
        loop = p["PCN_LOOP"]
        (aliased if loop in LOOP_ALIASES else kept[loop]).extend(lines)
        loop = LOOP_ALIASES.get(loop, loop)
        item = groups[clean_name(p["PARK"])]
        item["lines"] += lines
        item["loops"].add(loop)
        item["raw"].add(p["PARK"])
        loop_lines[loop] += lines
    gap = shapely.multilinestrings(aliased).distance(shapely.multilinestrings(kept["Central Urban Loop"]))
    assert gap < 50, f"'Urban Central Loop' is {gap:.0f} m from the Central Urban Loop: do not merge"
    print(f"'Urban Central Loop' is {gap:.0f} m from the Central Urban Loop: merged")

    net = Network()
    water, places = load_osm()
    matcher = Matcher(net, {n: g["lines"] for n, g in groups.items()}, water)
    print(f"network: {len(net.ll)} edges ({time.time() - t0:.0f} s)")
    connectors, hits = [], {}
    for name in sorted(groups):
        item = groups[name]
        print(f"  {name} <- {sorted(item['raw'])}")
        paths, extra = matcher.match(name)
        if extra:
            print(f"    second pass: {sum(net.length[e] for e in extra):.0f} m of offset path")
        if not paths:
            print("    no rideable match: left out")
            continue
        out = []
        for steps in paths:
            coords = path_coords(net, steps)
            x, y = to_svy21.transform([c[0] for c in coords], [c[1] for c in coords])
            line = shapely.LineString(list(zip(x, y)))
            keep = shapely.get_coordinates(line.simplify(SIMPLIFY_M))
            index = {(a, b): i for i, (a, b) in enumerate(zip(x, y))}
            out.append((round(line.length), [coords[index[(a, b)]] for a, b in keep]))
        out.sort(key=lambda p: -p[0])
        hit = hits[name] = matcher.matched(name, paths, extra)
        every = [c for _, cs in out for c in cs]
        connectors.append({
            "id": slug(name), "name": name,
            "loops": sorted(slug(l.removesuffix(" Loop")) for l in item["loops"]),
            "lengthM": sum(m for m, _ in out), "matched": round(float(hit.mean()), 2),
            "bbox": [round(f(c[i] for c in every), 5) for f, i in ((min, 0), (min, 1), (max, 0), (max, 1))],
            "paths": [{"m": m, "line": encode(cs)} for m, cs in out],
        })
    add_marks(connectors, places)
    print(f"marks: {sum(len(p['marks']) for c in connectors for p in c['paths'])}")
    ids = [c["id"] for c in connectors]
    assert len(ids) == len(set(ids)), "duplicate connector ids"

    everything = shapely.multilinestrings(
        [shapely.LineString(np.column_stack(to_svy21.transform(*np.array(decode(p["line"])).T)))
         for c in connectors for p in c["paths"]])
    shapely.prepare(everything)
    offset_pts = [pt for n, hit in hits.items() for pt, h in zip(gov_samples(groups[n]["lines"]), hit) if h]
    offset_tree = shapely.STRtree(offset_pts)
    rows = []
    for loop in sorted(loop_lines):
        pts = gov_samples(loop_lines[loop])
        hit = shapely.dwithin(everything, pts, MATCHED_M)
        hit[offset_tree.query(pts, predicate="dwithin", distance=1)[0]] = True
        pct = 100 * float(hit.mean())
        lid = slug(loop.removesuffix(" Loop"))
        km = sum(c["lengthM"] for c in connectors if lid in c["loops"]) / 1000
        gov_km = sum(l.length for l in loop_lines[loop]) / 1000
        rows.append((loop, pct, km, gov_km))
        print(f"{loop}: {pct:.1f}% matched, paths {km:.1f} km, NParks line {gov_km:.1f} km"
              + ("  ** UNDER 80% **" if pct < 80 else ""))
    low = [(c["name"], c["matched"]) for c in connectors if c["matched"] < 0.8]
    print(f"connectors under 80%: {low}")

    data = {"version": 1, "built": date.today().isoformat(), "precision": 5,
            "loops": [{"id": slug(l.removesuffix(" Loop")), "name": l} for l in sorted(loop_lines)],
            "connectors": connectors}
    OUT.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False))
    print(f"{len(connectors)} connectors, {OUT.stat().st_size / 1e3:.0f} KB, {time.time() - t0:.0f} s")

    doc = DOC.read_text()
    doc = doc.replace(data_md_section(doc), "").rstrip("\n")
    section = "\n".join([
        MARKER, "",
        f"`web/public/data/connectors.json`, built by `pipeline/connectors.py` on {data['built']}: "
        f"{len(connectors)} named connectors following rideable paths (format at the top of the script).",
        "Path km includes both banks and branches, so it can exceed the NParks line. It is not a riding distance:",
        "use one path's own `m`. A later path is cut where it repeats an earlier one for 100 m or more.", "",
        "Each path has `marks: [{m, name}]`, good places to start or end a section (`m` metres along its line), at",
        "least 200 m apart: stations and hawker centres (`pois.json`), named bridges, named streets, other",
        "connectors and parks (OpenStreetMap). A path may have none.", "",
        "| Loop | NParks line matched | Path km | NParks km |", "|---|---|---|---|",
        *[f"| {l} | {p:.0f}% | {k:.1f} | {g:.1f} |" for l, p, k, g in rows], "",
    ])
    DOC.write_text(f"{doc}\n\n{section}")


if __name__ == "__main__":
    main()
