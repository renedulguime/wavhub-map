#!/usr/bin/env node
// Builds data/dist/transit.db: public transport routes (jeepney, bus, UV Express, P2P, rail, ferry)
// taken from OpenStreetMap route relations in the Philippines extract.
//
//   route      one row per route: names, operator, colour, full geometry, ordered stops
//   seg        every road/rail segment (OSM way) used by at least one route, with its geometry
//   seg_route  which routes run over which segment
//   seg_geo    R-tree over the segments, for "which routes pass here?"
//   tiles      vector tiles (layer "routes") of the segments, for drawing the network
//
// Usage: cd tools/transit && npm install && node build.mjs
// The extract is read three times (relations, then ways, then nodes); about 5 minutes in total.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';
import { createOSMStream } from 'osm-pbf-parser-node';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pbf = path.join(root, 'data', 'sources', 'philippines-latest.osm.pbf');
const out = path.join(root, 'data', 'dist', 'transit.db');
const tmp = `${out}.tmp`;
if (!fs.existsSync(pbf)) throw new Error(`OSM extract not found: ${pbf} (run scripts/build-tiles.mjs first)`);

const ROUTE_TYPES = new Set(['bus', 'share_taxi', 'jeepney', 'minibus', 'trolleybus', 'train', 'light_rail', 'subway', 'monorail', 'tram', 'ferry']);
const RAIL = new Set(['train', 'light_rail', 'subway', 'monorail', 'tram']);
// member roles that are part of the travelled path (platforms and stop positions are not)
const PATH_ROLES = new Set(['', 'forward', 'backward', 'hail_and_ride', 'route', 'inactive', 'reverse']);
const KINDS = ['jeepney', 'bus', 'uv', 'p2p', 'rail', 'ferry']; // also the drawing priority, lowest first

/** jeepney / bus / uv / p2p / rail / ferry from the relation's tags (Philippine tagging conventions). */
function kindOf(t) {
  if (RAIL.has(t.route)) return 'rail';
  if (t.route === 'ferry') return 'ferry';
  const text = `${t.name || ''} ${t.network || ''} ${t.operator || ''} ${t.ref || ''}`;
  if (/\bUV\b|UV Express/i.test(text)) return 'uv';
  if (/\bP2P\b|point[- ]to[- ]point/i.test(text)) return 'p2p';
  if (t.route === 'jeepney' || t.bus === 'share_taxi' || /jeepney|\bPUJ\b/i.test(text)) return 'jeepney';
  if (t.route === 'share_taxi') return 'jeepney'; // shared taxis that are not UV Express are jeepneys here
  // Cebu jeepney route codes look like 04L, 21D, 62C; some are mapped as plain bus routes
  if (/Region VII/i.test(t.network || '') && /^\d{2}[A-Z](\b|x$)/.test(t.ref || '')) return 'jeepney';
  return 'bus';
}

const t0 = Date.now();
const lap = (msg) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${msg}`);
const stream = (tags) => createOSMStream(pbf, { withTags: tags, withInfo: false });

// ---------- pass 1: route relations ----------
const routes = [];
const wayIds = new Set();
const stopIds = new Set();
for await (const item of stream({ node: false, way: false, relation: true })) {
  if (item.type !== 'relation') continue;
  const t = item.tags || {};
  if (t.type !== 'route' || !ROUTE_TYPES.has(t.route)) continue;
  const ways = [];
  const stops = [];
  for (const m of item.members || []) {
    const role = m.role || '';
    if (m.type === 'way' && PATH_ROLES.has(role)) { ways.push(m.ref); wayIds.add(m.ref); }
    else if (m.type === 'node' && /^(stop|platform)/.test(role)) { stops.push(m.ref); stopIds.add(m.ref); }
  }
  if (!ways.length) continue;
  routes.push({ id: item.id, tags: t, kind: kindOf(t), ways, stops });
}
lap(`${routes.length} routes, ${wayIds.size} segments, ${stopIds.size} stops referenced`);

// ---------- pass 2: the ways those routes use ----------
const wayRefs = new Map(); // way id -> node ids
const nodeIds = new Set(stopIds);
for await (const item of stream({ node: false, way: false, relation: false })) {
  if (item.type === 'relation') break; // relations come last in the file
  if (item.type !== 'way' || !wayIds.has(item.id)) continue;
  wayRefs.set(item.id, item.refs);
  for (const r of item.refs) nodeIds.add(r);
}
lap(`${wayRefs.size} segments found, ${nodeIds.size} nodes needed`);

// ---------- pass 3: node coordinates (and stop names) ----------
const coords = new Map(); // node id -> [lon, lat]
const stopNames = new Map();
for await (const item of stream({ node: ['name', 'name:en'], way: false, relation: false })) {
  if (item.type === 'way') break; // nodes come first in the file
  if (item.type !== 'node' || !nodeIds.has(item.id)) continue;
  coords.set(item.id, [Math.round(item.lon * 1e6) / 1e6, Math.round(item.lat * 1e6) / 1e6]);
  if (stopIds.has(item.id) && item.tags) stopNames.set(item.id, item.tags.name || item.tags['name:en'] || null);
}
lap(`${coords.size} node positions read`);

// ---------- assemble ----------
const segGeom = new Map(); // way id -> [[lon,lat],...]
for (const [id, refs] of wayRefs) {
  const line = refs.map((r) => coords.get(r)).filter(Boolean);
  if (line.length >= 2) segGeom.set(id, line);
}
const segRoutes = new Map(); // way id -> Set(route index)

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(tmp, { force: true });
const db = new DatabaseSync(tmp);
db.exec(`
  PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
  CREATE TABLE route (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, name TEXT, from_ TEXT, to_ TEXT, via TEXT,
    operator TEXT, network TEXT, colour TEXT, interval TEXT, fee TEXT, hours TEXT, wheelchair TEXT,
    length_km REAL, min_lon REAL, min_lat REAL, max_lon REAL, max_lat REAL,
    geom TEXT NOT NULL,   -- JSON MultiLineString coordinates
    stops TEXT            -- JSON [[lon, lat, name], ...] in travel order
  );
  CREATE TABLE seg (id INTEGER PRIMARY KEY, geom TEXT NOT NULL);
  CREATE TABLE seg_route (seg_id INTEGER NOT NULL, route_id INTEGER NOT NULL, PRIMARY KEY (seg_id, route_id)) WITHOUT ROWID;
  CREATE VIRTUAL TABLE seg_geo USING rtree(id, min_lon, max_lon, min_lat, max_lat);
  CREATE TABLE tiles (z INTEGER, x INTEGER, y INTEGER, data BLOB, PRIMARY KEY (z, x, y)) WITHOUT ROWID;
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
`);
const insRoute = db.prepare('INSERT INTO route VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
const insSeg = db.prepare('INSERT INTO seg VALUES (?,?)');
const insSegRoute = db.prepare('INSERT OR IGNORE INTO seg_route VALUES (?,?)');
const insGeo = db.prepare('INSERT INTO seg_geo VALUES (?,?,?,?,?)');
const insTile = db.prepare('INSERT INTO tiles VALUES (?,?,?,?)');
const insMeta = db.prepare('INSERT INTO meta VALUES (?,?)');

const km = (a, b) => {
  const r = Math.PI / 180;
  const x = (b[0] - a[0]) * r * Math.cos(((a[1] + b[1]) / 2) * r);
  const y = (b[1] - a[1]) * r;
  return Math.hypot(x, y) * 6371;
};
const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
const counts = Object.fromEntries(KINDS.map((k) => [k, 0]));

db.exec('BEGIN');
let kept = 0;
for (const r of routes) {
  const lines = [];
  let length = 0;
  let b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const w of r.ways) {
    const line = segGeom.get(w);
    if (!line) continue;
    // join onto the previous piece when they share an end point, so the route is a few long lines
    const last = lines[lines.length - 1];
    const tail = last?.[last.length - 1];
    if (tail && tail[0] === line[0][0] && tail[1] === line[0][1]) last.push(...line.slice(1));
    else if (tail && tail[0] === line[line.length - 1][0] && tail[1] === line[line.length - 1][1]) last.push(...[...line].reverse().slice(1));
    else lines.push([...line]);
    for (let i = 1; i < line.length; i++) length += km(line[i - 1], line[i]);
    for (const [x, y] of line) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
    if (!segRoutes.has(w)) segRoutes.set(w, new Set());
    segRoutes.get(w).add(r);
  }
  if (!lines.length) continue;
  const t = r.tags;
  const stops = r.stops.map((s) => (coords.has(s) ? [...coords.get(s), stopNames.get(s) || null] : null)).filter(Boolean);
  insRoute.run(
    r.id, r.kind, clean(t.ref), clean(t.name) || clean(t['name:en']), clean(t.from), clean(t.to), clean(t.via),
    clean(t.operator), clean(t.network), /^#[0-9a-f]{3,8}$/i.test(t.colour || '') ? t.colour : null,
    clean(t.interval), clean(t.charge) || clean(t.fee), clean(t.opening_hours), clean(t.wheelchair),
    Math.round(length * 10) / 10, b[0], b[1], b[2], b[3], JSON.stringify(lines), stops.length ? JSON.stringify(stops) : null,
  );
  counts[r.kind]++;
  kept++;
}

const features = [];
for (const [id, set] of segRoutes) {
  const line = segGeom.get(id);
  insSeg.run(id, JSON.stringify(line));
  let b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of line) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
  insGeo.run(id, b[0], b[2], b[1], b[3]);
  const kinds = new Set();
  for (const r of set) { insSegRoute.run(id, r.id); kinds.add(r.kind); }
  // k = the kind drawn on top; j/b/u/p/r/f = 1 when that kind uses the segment (for per-kind filters)
  const props = { n: set.size, k: [...KINDS].reverse().find((k) => kinds.has(k)) };
  for (const k of kinds) props[k[0]] = 1;
  features.push({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: line } });
}
db.exec('COMMIT');
lap(`${kept} routes stored (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}), ${features.length} segments`);

// ---------- vector tiles ----------
const MAXZOOM = 13; // the map overzooms beyond this
const index = geojsonvt({ type: 'FeatureCollection', features }, { maxZoom: MAXZOOM, indexMaxZoom: MAXZOOM, indexMaxPoints: 0, tolerance: 3, buffer: 64, extent: 4096 });
db.exec('BEGIN');
let tiles = 0;
let bytes = 0;
for (const { z, x, y } of index.tileCoords) {
  if (z < 5) continue;
  const tile = index.getTile(z, x, y);
  if (!tile?.features?.length) continue;
  const data = zlib.gzipSync(vtpbf.fromGeojsonVt({ routes: tile }, { version: 2 }), { level: 9 });
  insTile.run(z, x, y, data);
  tiles++;
  bytes += data.length;
}
db.exec('COMMIT');
lap(`${tiles} tiles (${(bytes / 1e6).toFixed(1)} MB)`);

insMeta.run('built_at', new Date().toISOString());
insMeta.run('routes', String(kept));
insMeta.run('counts', JSON.stringify(counts));
insMeta.run('minzoom', '5');
insMeta.run('maxzoom', String(MAXZOOM));
db.exec('CREATE INDEX seg_route_route ON seg_route(route_id); VACUUM;');
db.close();
fs.renameSync(tmp, out);
lap(`Transit data ready: ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
