// Public transport routes (jeepney, bus, UV Express, P2P, rail, ferry) from transit.db,
// built by tools/transit/build.mjs out of OpenStreetMap route relations.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { distanceMeters } from './search.js';

const KIND_ORDER = { rail: 0, bus: 1, p2p: 2, jeepney: 3, uv: 4, ferry: 5 };

/** Shortest distance in metres from a point to a polyline. */
function metersToLine(lon, lat, line) {
  const k = Math.cos((lat * Math.PI) / 180) * 111320;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - lon) * k, ay = (line[i - 1][1] - lat) * 111320;
    const dx = (line[i][0] - line[i - 1][0]) * k, dy = (line[i][1] - line[i - 1][1]) * 111320;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

const SUMMARY = 'id, kind, ref, name, from_ AS "from", to_ AS "to", via, operator, network, colour, length_km';

export class Transit {
  constructor(file) {
    this.file = file;
    this.db = null;
    this.meta = {};
  }

  open() {
    if (!fs.existsSync(this.file)) return false;
    this.close();
    this.db = new DatabaseSync(this.file, { readOnly: true });
    this.db.exec('PRAGMA mmap_size = 134217728; PRAGMA cache_size = -8000;');
    for (const { k, v } of this.db.prepare('SELECT k, v FROM meta').all()) this.meta[k] = v;
    this.q = {
      tile: this.db.prepare('SELECT data FROM tiles WHERE z = ? AND x = ? AND y = ?'),
      segs: this.db.prepare(`SELECT s.id, s.geom FROM seg_geo g JOIN seg s ON s.id = g.id
        WHERE g.max_lon >= ? AND g.min_lon <= ? AND g.max_lat >= ? AND g.min_lat <= ? LIMIT 400`),
      route: this.db.prepare('SELECT * FROM route WHERE id = ?'),
      search: this.db.prepare(`SELECT ${SUMMARY} FROM route
        WHERE ref LIKE ?1 OR name LIKE ?1 OR from_ LIKE ?1 OR to_ LIKE ?1 OR operator LIKE ?1
        ORDER BY (ref LIKE ?2) DESC, length(name) LIMIT ?3`),
    };
    return true;
  }

  close() {
    try { this.db?.close(); } catch { /* ignore */ }
    this.db = null;
  }

  get ready() {
    return !!this.db;
  }

  get info() {
    if (!this.db) return { ready: false };
    return { ready: true, routes: Number(this.meta.routes), counts: JSON.parse(this.meta.counts || '{}'), built: this.meta.built_at };
  }

  /** Gzipped vector tile bytes, or null. */
  tile(z, x, y) {
    return this.db ? this.q.tile.get(z, x, y)?.data || null : null;
  }

  tilejson(baseUrl) {
    return {
      tilejson: '3.0.0', name: 'WAVHub transit routes', scheme: 'xyz',
      attribution: '', // same source as the base map, which already credits OpenStreetMap
      tiles: [`${baseUrl}/transit/{z}/{x}/{y}.pbf`],
      minzoom: Number(this.meta.minzoom || 5), maxzoom: Number(this.meta.maxzoom || 13),
      vector_layers: [{ id: 'routes', fields: { n: 'Number of routes on this segment', k: 'Top kind: jeepney, bus, uv, p2p, rail, ferry' } }],
    };
  }

  /** Routes whose path passes within `radius` metres of the point, nearest road first. */
  near(lon, lat, { radius = 40, limit = 80 } = {}) {
    if (!this.db) return [];
    const dLat = radius / 111320;
    const dLon = radius / (111320 * Math.cos((lat * Math.PI) / 180));
    const hits = [];
    for (const s of this.q.segs.all(lon - dLon, lon + dLon, lat - dLat, lat + dLat)) {
      const m = metersToLine(lon, lat, JSON.parse(s.geom));
      if (m <= radius) hits.push({ id: s.id, m });
    }
    if (!hits.length) return [];
    hits.sort((a, b) => a.m - b.m);
    const segIds = hits.slice(0, 60).map((h) => h.id);
    const dist = new Map(hits.map((h) => [h.id, h.m]));
    const rows = this.db.prepare(`SELECT ${SUMMARY.split(', ').map((c) => `r.${c}`).join(', ')}, MIN(sr.seg_id) AS seg
      FROM seg_route sr JOIN route r ON r.id = sr.route_id
      WHERE sr.seg_id IN (${segIds.map(() => '?').join(',')}) GROUP BY r.id`).all(...segIds);
    return rows
      .map(({ seg, ...r }) => ({ ...r, distance_m: Math.round(dist.get(seg) ?? 0) }))
      .sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || String(a.ref || a.name || '').localeCompare(String(b.ref || b.name || ''), 'en', { numeric: true }))
      .slice(0, limit);
  }

  /** One route with its geometry (GeoJSON) and stops. */
  route(id) {
    const r = this.db && this.q.route.get(id);
    if (!r) return null;
    const stops = r.stops ? JSON.parse(r.stops) : [];
    return {
      id: r.id, kind: r.kind, ref: r.ref, name: r.name, from: r.from_, to: r.to_, via: r.via,
      operator: r.operator, network: r.network, colour: r.colour, interval: r.interval, fee: r.fee,
      hours: r.hours, wheelchair: r.wheelchair, length_km: r.length_km,
      bounds: [r.min_lon, r.min_lat, r.max_lon, r.max_lat],
      osm: `https://www.openstreetmap.org/relation/${r.id}`,
      geometry: { type: 'MultiLineString', coordinates: JSON.parse(r.geom) },
      stops: stops.map(([lon, lat, name]) => ({ lon, lat, name })),
    };
  }

  search(text, limit = 20) {
    if (!this.db) return [];
    const like = `%${text.replace(/[%_]/g, ' ').trim()}%`;
    return this.q.search.all(like, `${text.trim()}%`, limit);
  }
}

export { distanceMeters };
