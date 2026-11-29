# Data sources

## What is in WAVHub Map today

| Dataset | Used for | Source | Licence |
| --- | --- | --- | --- |
| **OpenStreetMap Philippines** (full country extract, updated daily, ~615 MB `.osm.pbf`) | Everything: roads, buildings, POIs, land use, boundaries, routing graph | [Geofabrik](https://download.geofabrik.de/asia/philippines.html) | ODbL 1.0 |
| **Photon / Nominatim Philippines dump** (OSM addresses already resolved to street → barangay → city → province, weekly) | Search index, reverse geocoding, nearby | [GraphHopper Photon downloads](https://download1.graphhopper.com/public/asia/philippines/) | ODbL 1.0 (derived from OSM) |
| **OSM water polygons** | Clean coastlines / sea at every zoom | [osmdata.openstreetmap.de](https://osmdata.openstreetmap.de/data/water-polygons.html) | ODbL 1.0 |
| **Natural Earth** | Low-zoom country outlines, oceans, labels | [naturalearthdata.com](https://www.naturalearthdata.com/) | Public domain |
| **OSM lake centerlines** | Lake labels | [lukasmartinelli/osm-lakelines](https://github.com/lukasmartinelli/osm-lakelines) | ODbL 1.0 |
| **Noto Sans** glyphs | Map labels | [openmaptiles/fonts](https://github.com/openmaptiles/fonts) | OFL 1.1 |

There is only one OpenStreetMap database. Every "OSM Philippines map" (Geofabrik, HOT exports,
OpenStreetMap PH community extracts, BBBike, Protomaps downloads…) is a cut of that same data, so
merging them adds nothing: the Geofabrik country extract already *is* the complete, current OSM
Philippines. What makes the map "smart" is how much of that data we use — and we use all of it:
tiles, addresses, POIs and the road graph all come from the same weekly snapshot.

## Satellite imagery (the one part that is not self-hosted)

The **Satellite** style draws WAVHub's own roads, labels and POIs over **Esri World Imagery**, loaded
by the browser straight from Esri (`server.arcgisonline.com`). No free high-resolution imagery may be
copied and self-hosted, so this layer depends on Esri's service and terms of use: keep the
"Imagery © Esri, Maxar, Earthstar Geographics" attribution, and for commercial or high-volume use
create an ArcGIS Location Platform account and switch to its keyed basemap URL via
`SATELLITE_TILE_URL`. A fully open but low-resolution (10 m) alternative is Sentinel-2 cloudless.

## Other third-party sources loaded by the browser

| What | Source | Terms |
| --- | --- | --- |
| Terrain (hillshade, 3D) | [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) on the AWS Open Data registry; for the Philippines the elevation comes from SRTM (USGS, public domain) | Attribution required ("Mapzen", data sources) |
| Place photos and descriptions | Wikipedia REST API, Wikidata, Wikimedia Commons, found through the `wikipedia` / `wikidata` / `wikimedia_commons` tags in OSM (about 16,000 places in the Philippines) | Free licences; each photo links to its source page for credit |
| Street view | [Mapillary](https://www.mapillary.com/) street-level photos (CC BY-SA), needs a free client token in `MAPILLARY_TOKEN` | Attribution "© Mapillary"; coverage depends on community uploads |

## Software (all open source, self-hosted)

| Part | Project | Licence |
| --- | --- | --- |
| Tile generation | [Planetiler](https://github.com/onthegomap/planetiler) + OpenMapTiles schema | Apache-2.0 / BSD-3 + CC-BY (schema) |
| Tile storage | [PMTiles](https://github.com/protomaps/PMTiles) | BSD-3 |
| Map rendering | [MapLibre GL JS](https://maplibre.org/) | BSD-3 |
| Routing | [Valhalla](https://github.com/valhalla/valhalla) | MIT |
| Search | WAVHub's own (SQLite FTS5 + R-tree, this repo) | — |

## Datasets that could be added later (not OSM)

These are different databases with their own licences and need a proper conflation step
(matching against OSM so places are not duplicated) before they can be merged:

- **Overture Maps – Places** (~millions of extra PH businesses from Meta/Microsoft; CDLA-Permissive 2.0)
  → more POIs in search. Quality varies; needs de-duplication against OSM.
- **Overture / Microsoft / Google Open Buildings** → building footprints in rural areas OSM has not mapped yet.
- **PSA PSGC** (official region / province / city / barangay codes) → attach official codes to
  search results for forms and reports.
- **NAMRIA / PhilGIS / HDX administrative boundaries** → official barangay polygons where OSM is incomplete.
- **Terrain (Copernicus DEM / SRTM)** → hillshade, contours and elevation-aware bike/walk routing.
- **GTFS feeds** (LRT/MRT, EDSA Carousel, P2P where published) → public-transport *routing* (trip planning with transfers and times). The routes themselves are already shown from OSM route relations (about 1,600 routes: jeepney, bus, UV Express, P2P, rail, ferry), but OSM has no timetables.


## Attribution rule

Wherever the map, search results or routes are shown, keep **"© OpenStreetMap contributors"**
visible. The built-in styles and the web app already do this.

## Official administrative areas (PSGC) and boundaries

Built by `tools/admin/build.mjs` into `admin.db` (about 100 MB): 18 regions, 86 provinces and districts,
1,642 cities and municipalities, 42,008 barangays.

| What | Source | Licence / notes |
| --- | --- | --- |
| PSGC codes, official names, 2024 census population, city and income classes | Philippine Statistics Authority, Philippine Standard Geographic Code (3Q 2026 publication) | Public reference data of the PSA. Credit: "PSGC, Philippine Statistics Authority". |
| Boundary shapes | NAMRIA and PSA, published by UN OCHA as the Philippines common operational dataset (HDX COD-AB); taken from the pinned release v1.1.1 of `faeldon/philippines-json-maps`, which re-codes them to the current PSGC | CC BY 3.0 IGO. Credit: "NAMRIA and PSA via OCHA". The download is checked against a fixed SHA-256. |

The boundaries were drawn for the census and for humanitarian work. They are **indicative**: fine for
"which barangay is this address in?", reports and delivery zones, not for land or border disputes.
Four recently created barangays have a PSGC entry but no shape yet; they are listed without an outline.
To move to a newer PSGC release, update the release tag, checksum and CSV path at the top of the builder.
