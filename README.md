# Kayuh

Cycling routes in Singapore that stay on park connectors, avoid roads, and end at legal bike
parking. They're split into legs that each fit a HelloRide or Anywheel free 30-minute ride.

See [KICKOFF.md](KICKOFF.md) for the why, [PLAN.md](PLAN.md) for phases,
[docs/FEATURES.md](docs/FEATURES.md) for features, and [docs/DATA.md](docs/DATA.md) for data coverage.

## How it fits together

```
data/fetch.py        OSM (Geofabrik) + data.gov.sg (NParks PCN, LTA/URA cycling paths, LTA racks, hawkers)
pipeline/build.py    classify → conflate → graph → web/public/data/{graph.bin, pois.json, tiles/}
packages/router      TypeScript router: A*, profiles, parking-aware 30-min legs, loops, GPX (runs in the browser)
web/                 Preact + MapLibre PWA (Calm design); the router runs in a Web Worker
worker/              Cloudflare Worker (Hono + D1): serves web/dist and /api (search, conditions, routes, rides, feedback)
```

## Run it locally

```bash
npm install
```

```bash
LTA_DATAMALL_KEY=your-key .venv/bin/python data/fetch.py
```

```bash
npm run pipeline
```

```bash
npm run dev
```

Then open http://127.0.0.1:8790 (the `kayuh` preview config). Add `?sim=20` to play ride mode
back at 20× speed without GPS.

Local sign-in: `wrangler.toml` turns on Cloudflare Access, which doesn't exist locally. Create
`worker/.dev.vars` (git-ignored) with `DEV_AUTH=1`, `ACCESS_TEAM_DOMAIN=` and `ACCESS_AUD=` (blank).
Then the Crew tab offers a test sign-in where you can be any email.

The first setup needs a Python 3.12 venv with the pipeline's dependencies:

```bash
python3.12 -m venv .venv && .venv/bin/pip install osmium shapely pyproj requests pytest
```

The pipeline also needs `tippecanoe` (`brew install tippecanoe`) for the map tiles.

## Tests

```bash
npm test
```

```bash
npm run golden
```

```bash
npm test -w worker
```

- `npm test`: router unit tests and pipeline classifier tests.
- `npm run golden`: the six golden routes plus a loop, on the real Singapore graph.
- `npm test -w worker`: API tests against the real SQL migrations.

## Deploy (not done yet)

1. Create the database with `npx wrangler d1 create kayuh` (in `worker/`).
2. Put the id it prints into `worker/wrangler.toml`.
3. Run `npm run deploy`.

## Place search (OneMap)

Search needs a free OneMap account. Set its email and password as Worker secrets, from `worker/`:

```bash
npx wrangler secret put ONEMAP_EMAIL
```

```bash
npx wrangler secret put ONEMAP_PASSWORD
```

Locally, put the same two names in `worker/.dev.vars` (git-ignored). The Worker logs in and renews
the 3-day token itself, caching it in D1 (the password is never stored there). Without the secrets
search returns "Place search isn't set up yet".
