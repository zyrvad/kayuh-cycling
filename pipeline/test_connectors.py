import shapely

from connectors import Matcher, Network, decode, encode, to_svy21

LAT = 1.39
METRE = 1 / 111_000  # degrees


def path(north_m, name="", tier=0, west=103.920, east=103.925):
    """A west-east path `north_m` metres north of LAT, in pieces of about 110 m."""
    lons = [west + (east - west) * i / 5 for i in range(6)]
    return [{"properties": {"t": tier, "n": name},
             "geometry": {"type": "LineString", "coordinates": [[a, LAT + north_m * METRE], [b, LAT + north_m * METRE]]}}
            for a, b in zip(lons, lons[1:])]


def line(north_m, west=103.920, east=103.925):
    x, y = to_svy21.transform([west, east], [LAT + north_m * METRE] * 2)
    return shapely.LineString(list(zip(x, y)))


def run(features, gov=None, water=()):
    matcher = Matcher(Network(features), gov or {"Test Park Connector": [line(0)]}, water)
    paths, extra = matcher.match("Test Park Connector")
    return paths, extra, matcher.matched("Test Park Connector", paths, extra).mean() if paths else 0


def test_offset_line_takes_the_parallel_path():
    for name in ("", "Test Park Connector"):
        paths, extra, matched = run(path(35, name))
        assert len(paths) == 1 and len(extra) == 5 and matched > 0.95


def test_footpaths_and_other_connectors_are_not_taken_from_afar():
    assert run(path(35, tier=3))[0] == []
    assert run(path(35, "Other Park Connector"))[0] == []
    gov = {"Test Park Connector": [line(0)], "Other Park Connector": [line(45)]}
    assert run(path(35), gov)[0] == []


def test_opposite_bank_is_not_taken():
    river = [line(20)]
    for name in ("", "Test Park Connector"):
        assert run(path(40, name), water=river)[0] == []
    # With a path on the near bank as well, only that one is used.
    paths, extra, _ = run(path(-30) + path(40), water=river)
    assert len(paths) == 1 and extra == {0, 1, 2, 3, 4}


def test_tight_match_comes_first():
    paths, extra, _ = run(path(5) + path(35))
    assert len(paths) == 1 and not extra


def test_polyline_round_trip():
    coords = [(103.92, 1.39), (103.92551, 1.38712)]
    assert decode(encode(coords)) == coords


def test_bulging_line_is_joined_by_the_path_of_the_same_name():
    # Matched ends, and between them the line bulges 180 m away from a straight path.
    ends = path(0, west=103.920, east=103.922) + path(0, west=103.928, east=103.930)
    xy = [to_svy21.transform(lon, LAT + n * METRE) for lon, n in
          ((103.920, 0), (103.922, 0), (103.923, 180), (103.927, 180), (103.928, 0), (103.930, 0))]
    gov = {"Test Park Connector": [shapely.LineString(xy)]}
    for name, pieces in (("Test Park Connector", 1), ("", 2)):
        straight = [{"properties": {"t": 0, "n": name}, "geometry": {
            "type": "LineString", "coordinates": [[103.922, LAT], [103.928, LAT]]}}]
        paths, _, matched = run(ends + straight, gov)
        assert len(paths) == pieces and matched < 0.7
