# WAVHub Map

WAVHub's own map of the Philippines, built from OpenStreetMap and served entirely from our own
servers — no Google Maps, no Mapbox, no per-request fees.

| Feature | How |
| --- | --- |
| Map (pan/zoom, light / dark / streets / satellite styles, 3D buildings, English / Filipino / local labels) | Own vector tiles (`ph.pmtiles`, OpenMapTiles schema) + own styles + own fonts |
| Search-as-you-type: places, streets, barangays, cities, POIs — understands *botika, palengke, simbahan…* | Own geocoder (SQLite FTS5 index of ~860k places) |
| "What's here?" — coordinates → house no., street, barangay, city, province, ZIP | Own reverse geocoder (R-tree) |
| Nearby: hospital, botika, gas, ATM, food, grocery, police, school, hotel, church, terminal, parking, EV | Same index |
| Directions: car, motorcycle, tricycle, bike, walk, truck, bus · alternatives · avoid tolls/ferries · multi-stop | Valhalla routing service |
| Reachable area (isochrones), distance matrix, stop-order optimisation, GPS trace snapping | Valhalla |
| Measure distance, share links, embed (`?embed=1`), installable PWA, long-press / right-click menu | Web app |
| Turn-by-turn navigation with voice, rerouting when off route, ETA, avoid highways, stop-order optimisation | Web app + Valhalla |
| Transit layer (rail lines, stations, terminals), Biking layer, one-way arrows, POI icons | Own vector tiles + own sprite (`tools/sprite`) |
| Coordinate search, saved places, recent searches, "Search this area" | Web app (saved in the browser) |
| Terrain (hillshade + 3D), place photos and descriptions (Wikipedia / Wikimedia Commons), Street view (Mapillary) | Open elevation tiles, OSM wiki tags, Mapillary API |
| Official areas: region, province, city/municipality and barangay of any point with PSGC codes and census population; boundaries layer; area search and outline | Own area data (`admin.db`, built by `tools/admin` from PSA's PSGC and NAMRIA/PSA boundaries published by OCHA) |
| Jeepney, bus, UV Express, P2P, train and ferry routes: network layer, "which routes pass here?", route details with stops, route search | Own route data (`transit.db`, built by `tools/transit` from OSM route relations) |
| Reviews and ratings: Google sign-in, one review per person per place, report button, admin moderation page (`/admin`) | Own database (`reviews.db` on a Railway volume) |
| WAVHub's own places (offices, branches, client sites): staff add and edit them on the map; each is public or staff-only; searchable and reviewable | Own database (same volume as the reviews) |
| Pin corrections: staff drag the pin of any place to the right spot ("Move pin"); search, place cards and directions then use it; "Reset pin" undoes it | Own database (same volume as the reviews) |
| Developer API + drop-in MapLibre style URLs for web, Android, iOS, Flutter | See `/docs` on the running server |

## How it fits together

```
GitHub Actions (weekly, free)                         Railway
┌──────────────────────────────────┐                  ┌───────────────────────────────┐
│ OSM Philippines extract (Geofabrik)                 │ map service  (services/map)   │
│   ├─ Planetiler  → ph.pmtiles    │  release assets  │  tiles, styles, fonts, search,│
│   ├─ build-search → search.db    │ ───────────────► │  web app, /api/*              │
│   ├─ fonts       → fonts.tar.gz  │
│   ├─ tools/transit → transit.db  │  "data-latest"   ├───────────────────────────────┤
│   └─ Valhalla    → valhalla_tiles.tar               │ routing service (optional)    │
└──────────────────────────────────┘                  │  services/routing (Valhalla)  │
                                                      └───────────────────────────────┘
```

The heavy work (building tiles and indexes needs ~4 GB RAM) runs in GitHub Actions. Railway only
*serves* the finished files, which is why the map service fits the free plan (0.5 GB RAM). The data is
baked into the Docker image, so no Railway volume is needed.

## Deploy to Railway

1. **Push this repo to GitHub.** The data release must be downloadable without a login, so the repo
   has to be public (it contains no secrets — only code and open map data).
2. **Build the data once:** GitHub → *Actions* → *Build Philippines map data* → *Run workflow*
   (about 30–60 minutes). It publishes the `data-latest` release and re-runs every Sunday.
3. **Railway → New Project → Deploy from GitHub repo**, pick this repo, then in the service settings:
   - *Root Directory*: `services/map` (Railway then builds `services/map/Dockerfile`)
   - *Healthcheck Path*: `/healthz`
   - *Variables*: `DATA_BASE_URL = https://github.com/<owner>/<repo>/releases/download/data-latest`
   - *Networking*: Generate Domain (port `8080`)
4. Open the domain. `/api/status` shows the data dates; `/docs` documents the API.
5. **Routing (optional, second service in the same project):** *New → GitHub Repo* (same repo),
   *Root Directory* `services/routing`, the same `DATA_BASE_URL` variable, no public domain needed.
   Then on the **map** service add `VALHALLA_URL = http://<routing-service-name>.railway.internal:8002`
   and set the routing service variable `PORT = 8002`.
   Valhalla wants about 1 GB RAM for the whole country: it is the part most likely to need the
   Hobby plan. Until it is running, the map hides nothing but shows "routing off" and the
   directions panel explains that routing is offline.

**Automatic deploys.** Railway is not connected to this repo through its GitHub app, so a push does not deploy by itself. Two workflows do it through the Railway API (`scripts/railway-deploy.sh`): `deploy.yml` on every push that touches `services/`, and `build-data.yml` after each weekly data build. Both need a repository secret `RAILWAY_TOKEN` holding a Railway *project token* (Railway dashboard → project → Settings → Tokens). Without the secret they skip the deploy with a warning.

### Map service variables

| Variable | Purpose |
| --- | --- |
| `DATA_BASE_URL` | Where to download `ph.pmtiles`, `search.db`, `fonts.tar.gz` (the `data-latest` release URL) |
| `VALHALLA_URL` | Routing service URL. Empty = routing off |
| `MAP_API_KEYS` | Comma-separated keys. When set, outside callers of `/api/*` need `?key=` or `x-api-key` (the built-in web map does not) |
| `TRUSTED_ORIGINS` | Comma-separated origins of your own web apps that may call the API without a key |
| `RATE_LIMIT_PER_MINUTE` | Per-IP API limit (default 300) |
| `PUBLIC_URL` | Force the public base URL used inside style JSON (normally auto-detected) |
| `SATELLITE_TILE_URL`, `SATELLITE_ATTRIBUTION`, `SATELLITE_MAXZOOM` | Imagery provider for the Satellite style (`{z}/{x}/{y}` raster tile URL). Default: Esri World Imagery |
| `TOMTOM_KEY` | TomTom API key (kept on the server, never sent to browsers). Turns on the Traffic layer (flow tiles fetched through `/traffic/{z}/{x}/{y}.png`) and "time with traffic" on routes (`/api/traffic/eta`). Check TomTom's terms for commercial use. |
| `TRAFFIC_TILE_URL`, `TRAFFIC_ATTRIBUTION`, `TRAFFIC_MAXZOOM`, `TRAFFIC_TILE_SIZE`, `TRAFFIC_REFRESH_SECONDS` | Live traffic overlay: a transparent `{z}/{x}/{y}` raster tile URL from a traffic provider (with its key). When set, a **Traffic** toggle and legend appear in the map. Empty = no traffic |
| `MAPILLARY_TOKEN` | Mapillary client access token (public by design). When set, **Street view** appears on place cards, in the right-click menu and as a coverage layer |
| `TERRAIN_TILE_URL`, `TERRAIN_ENCODING`, `TERRAIN_MAXZOOM`, `TERRAIN_ATTRIBUTION` | Elevation tiles for the **Terrain** layer (hillshade + 3D). Default: Terrain Tiles from the AWS Open Data registry. `TERRAIN_TILE_URL=off` removes the toggle |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID (Web application) for signing in to write reviews. Empty = reviews are read-only |
| `ADMIN_PASSWORD` | 8+ characters. Enables the moderation page at `/admin` |
| `USER_DATA_DIR` | Where `reviews.db` lives. In the Docker image this is `/app/userdata`, which **must be a Railway volume** or reviews are lost on every deploy |
| `STAFF_PASSCODE` | 8+ characters. Lets WAVHub staff unlock **Add a WAVHub place** (right-click the map) and see staff-only places. Empty = places are read-only |
| `BACKUP_TOKEN` | 24+ random characters. Lets the off-site backup job (private repo `wavhub-map-backups`) download the reviews from `/api/backup` |
| `SESSION_SECRET` | Optional. Signs the sign-in cookie; generated and stored with the reviews when not set |
| `MAP_BRAND` | Name shown in the UI (default `WAVHub Map`) |

### Reviews: what is stored

Reviews are WAVHub's own data, not OpenStreetMap's. For each reviewer the server keeps the Google
account id, display name and profile photo URL — no email address and no password. Reviews are the
one thing the weekly data build cannot recreate, so they are backed up three ways: a snapshot on the
volume every day (kept 14 days), **Download backup now** and **Restore from a backup file** on `/admin`,
and an encrypted daily copy in the private repo `wavhub-map-backups` (see its README for restoring).
`DEV_LOGIN=1` adds a sign-in without Google for local testing; never set it on a public server.

## Run locally (Windows / macOS / Linux)

Needs Node 24+ and Java 21+ (only for building tiles).

```
node scripts/build-tiles.mjs      # ~20-40 min, downloads the PH extract + helper datasets (~2 GB)
node scripts/build-search.mjs     # ~2 min
node scripts/build-fonts.mjs      # needs unzip and tar on PATH
cd services/map && npm install && npm start     # http://localhost:8080
```

Building the routing graph needs Docker: `bash scripts/build-routing.sh`.

## Data & licence

See [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md). Map data © OpenStreetMap contributors, licensed
ODbL — the attribution "© OpenStreetMap contributors" must stay visible on every map (the styles
already include it).
