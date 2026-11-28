# WAVHub routing service (Valhalla) with the Philippines road graph baked in.
# Car, motorcycle, tricycle/scooter, bicycle, walking, truck and bus routing, isochrones, matrix, map matching.
FROM debian:bookworm-slim AS data
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
ARG DATA_BASE_URL
COPY data-version.txt /tmp/
RUN test -n "$DATA_BASE_URL" || (echo "Set the DATA_BASE_URL service variable" && exit 1); \
    mkdir -p /data && curl -fL --retry 3 -o /data/valhalla_tiles.tar "$DATA_BASE_URL/valhalla_tiles.tar"

FROM ghcr.io/valhalla/valhalla:3.9.3
USER root
COPY --from=data /data/valhalla_tiles.tar /data/valhalla_tiles.tar
# Small tile cache + few threads so it stays inside a small container; raise both on bigger plans.
ENV PORT=8002 \
    VALHALLA_THREADS=2 \
    VALHALLA_CACHE_BYTES=104857600
COPY start.sh /start.sh
RUN chmod +x /start.sh
EXPOSE 8002
ENTRYPOINT []
CMD ["/start.sh"]
