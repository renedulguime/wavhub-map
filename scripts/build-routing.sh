#!/usr/bin/env bash
# Builds data/dist/valhalla_tiles.tar (Philippines routing graph) with the official Valhalla image.
# Needs Docker. Run from anywhere; the OSM extract is downloaded if it is not in data/sources/ yet.
set -euo pipefail
cd "$(dirname "$0")/.."
PBF=data/sources/philippines-latest.osm.pbf
mkdir -p data/sources data/valhalla data/dist
[ -f "$PBF" ] || curl -fL -o "$PBF" https://download.geofabrik.de/asia/philippines/philippines-latest.osm.pbf
cp scripts/valhalla-build.sh data/valhalla-build.sh
docker run --rm -u root -v "$PWD/data:/data" --entrypoint bash ghcr.io/valhalla/valhalla:3.9.3 /data/valhalla-build.sh
mv data/valhalla/valhalla_tiles.tar data/dist/valhalla_tiles.tar
ls -lh data/dist/valhalla_tiles.tar
