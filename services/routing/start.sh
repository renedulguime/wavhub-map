#!/bin/sh
set -e
valhalla_build_config \
  --mjolnir-tile-extract /data/valhalla_tiles.tar \
  --mjolnir-tile-dir /data/valhalla_tiles \
  --mjolnir-max-cache-size "${VALHALLA_CACHE_BYTES:-104857600}" \
  --httpd-service-listen "tcp://*:${PORT:-8002}" \
  --service-limits-isochrone-max-time-contour 120 \
  --service-limits-max-alternates 3 \
  > /data/valhalla.json
echo "WAVHub routing (Valhalla) on port ${PORT:-8002}, ${VALHALLA_THREADS:-2} threads"
exec valhalla_service /data/valhalla.json "${VALHALLA_THREADS:-2}"
