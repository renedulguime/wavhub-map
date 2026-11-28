#!/usr/bin/env bash
# Runs INSIDE the Valhalla container (see build-routing.sh). /data is the repo's data/ folder.
set -euo pipefail
PBF=/data/sources/philippines-latest.osm.pbf
cd /data/valhalla
rm -rf tiles valhalla_tiles.tar admin.sqlite tz.sqlite
valhalla_build_config \
  --mjolnir-tile-dir /data/valhalla/tiles \
  --mjolnir-tile-extract /data/valhalla/valhalla_tiles.tar \
  --mjolnir-timezone /data/valhalla/tz.sqlite \
  --mjolnir-admin /data/valhalla/admin.sqlite > valhalla.json
valhalla_build_timezones > tz.sqlite
valhalla_build_admins -c valhalla.json "$PBF"
valhalla_build_tiles -c valhalla.json "$PBF"
valhalla_build_extract -c valhalla.json -v
chmod -R a+rw /data/valhalla
