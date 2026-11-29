#!/usr/bin/env node
// Builds data/dist/admin.db: official Philippine administrative areas with PSGC codes.
//
//   area       every region, province/district, city/municipality, sub-municipality and barangay:
//              10-digit PSGC code, official name, parents, 2024 population, classes, bounding box
//   area_geom  polygons of barangays and cities/municipalities, for "which barangay is this point in?"
//   area_geo   R-tree over those polygons
//   tiles      vector tiles of the boundaries (layers: region, province, citymun, barangay, barangay_label)
//
// Sources (pinned releases, checksums verified):
//   boundaries  github.com/faeldon/philippines-json-maps  - NAMRIA and PSA geometry published by OCHA
//               (HDX COD-AB, CC BY 3.0 IGO), re-coded to the current PSGC
//   PSGC table  Philippine Statistics Authority, PSGC publication (via the same project's CSV extract)
//
// The boundaries are indicative (drawn for the census), not a legal description of any border.
//
// Usage: cd tools/admin && npm install && node build.mjs     (needs `unzip` on PATH)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';

const MAPS_RELEASE = 'v1.1.1';
const MAPS_ZIP = `https://github.com/faeldon/philippines-json-maps/releases/download/${MAPS_RELEASE}/geojson-hires.zip`;
const MAPS_SHA256 = 'd6aedda878af0884f112d992183639df61f5e74af380cf71a589055f9437a348';
const PSGC_RELEASE = '3Q 2026';
const PSGC_CSV = 'https://raw.githubusercontent.com/faeldon/philippines-psgc-shapefiles/v1.0.1/data/psgc/2026-3q/psgc.csv';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcDir = path.join(root, 'data', 'sources', 'admin');
const workDir = path.join(root, 'data', 'tmp', 'admin');
const out = path.join(root, 'data', 'dist', 'admin.db');
const tmp = `${out}.tmp`;
const t0 = Date.now();
const lap = (msg) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${msg}`);

async function download(url, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  console.log(`Downloading ${url}`);
  const res = await fetch(url, { headers: { 'user-agent': 'wavhub-map-builder/1.0' } });
  if (!res.ok) throw new Error(`Download failed ${res.status} ${url}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

// ---------- inputs ----------
const zip = path.join(srcDir, 'geojson-hires.zip');
const csv = path.join(srcDir, 'psgc.csv');
await download(MAPS_ZIP, zip);
await download(PSGC_CSV, csv);
const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
if (sha !== MAPS_SHA256) throw new Error(`Checksum mismatch for ${zip}: got ${sha}`);
fs.rmSync(workDir, { recursive: true, force: true });
fs.mkdirSync(workDir, { recursive: true });
execFileSync('unzip', ['-q', '-o', zip, '-d', workDir], { stdio: 'inherit' });
lap('boundary files unpacked, checksum ok');

// ---------- PSGC table ----------
/** Minimal RFC 4180 parser (the PSA header cells contain line breaks inside quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const code10 = (v) => String(v ?? '').replace(/\D/g, '').padStart(10, '0');
const LEVELS = { Reg: 'region', Prov: 'province', Dist: 'district', City: 'city', Mun: 'municipality', SubMun: 'submunicipality', Bgy: 'barangay' };

const table = parseCsv(fs.readFileSync(csv, 'utf8'));
const header = table.findIndex((r) => r.some((c) => /10-digit PSGC/i.test(c)));
const col = (re) => table[header].findIndex((c) => re.test(c.replace(/\s+/g, ' ')));
const C = { code: col(/10-digit PSGC/i), name: col(/^Name$/i), old: col(/Correspondence/i), level: col(/Geographic Level/i), cityClass: col(/City Class/i), income: col(/Income/i), urban: col(/Urban/i), pop: col(/Population/i) };
const psgc = new Map();
for (const r of table.slice(header + 1)) {
  if (!/^\d{9,10}$/.test((r[C.code] || '').trim())) continue;
  const level = LEVELS[(r[C.level] || '').trim()];
  if (!level) continue;
  psgc.set(code10(r[C.code]), {
    name: r[C.name].trim(), level, old: (r[C.old] || '').trim() || null, cityClass: (r[C.cityClass] || '').trim() || null,
    income: (r[C.income] || '').trim() || null, urban: (r[C.urban] || '').trim() || null,
    pop: Number(String(r[C.pop] || '').replace(/[^\d]/g, '')) || null,
  });
}
lap(`PSGC table: ${psgc.size} areas`);

// ---------- geometry helpers ----------
const round = (n) => Math.round(n * 1e5) / 1e5; // ~1 m
const polygonsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);
function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  return a / 2;
}
/** Centre of the largest piece (area-weighted centroid of its outer ring), for labels and "zoom to". */
function labelPoint(geometry) {
  let best = null, bestArea = -1;
  for (const poly of polygonsOf(geometry)) { const a = Math.abs(ringArea(poly[0])); if (a > bestArea) { bestArea = a; best = poly[0]; } }
  let x = 0, y = 0, f = 0;
  for (let i = 0, j = best.length - 1; i < best.length; j = i++) {
    const k = best[j][0] * best[i][1] - best[i][0] * best[j][1];
    x += (best[j][0] + best[i][0]) * k; y += (best[j][1] + best[i][1]) * k; f += k;
  }
  return f ? [x / (3 * f), y / (3 * f)] : best[0];
}
function bboxOf(geometry) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const poly of polygonsOf(geometry)) for (const [x, y] of poly[0]) { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; }
  return b;
}
const readFeatures = (dir, pattern) => fs.readdirSync(path.join(workDir, 'geojson', dir, 'hires')).filter((f) => pattern.test(f))
  .flatMap((f) => JSON.parse(fs.readFileSync(path.join(workDir, 'geojson', dir, 'hires', f), 'utf8')).features);

// ---------- database ----------
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(tmp, { force: true });
const db = new DatabaseSync(tmp);
db.exec(`
  PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
  CREATE TABLE area (
    code TEXT PRIMARY KEY,          -- 10-digit PSGC
    level TEXT NOT NULL,            -- region | province | district | city | municipality | submunicipality | barangay
    name TEXT NOT NULL,
    region TEXT, province TEXT, citymun TEXT,   -- parent codes (NULL where not applicable)
    population INTEGER, city_class TEXT, income_class TEXT, urban_rural TEXT, old_code TEXT,
    area_km2 REAL, lon REAL, lat REAL,
    min_lon REAL, min_lat REAL, max_lon REAL, max_lat REAL,
    has_shape INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX area_name ON area(name COLLATE NOCASE);
  CREATE INDEX area_parent ON area(citymun, level);
  CREATE TABLE area_geom (id INTEGER PRIMARY KEY, code TEXT NOT NULL, kind TEXT NOT NULL, geom BLOB NOT NULL); -- geom: gzipped JSON [polygon[ring[[lon,lat]]]]
  CREATE VIRTUAL TABLE area_geo USING rtree(id, min_lon, max_lon, min_lat, max_lat);
  CREATE TABLE tiles (z INTEGER, x INTEGER, y INTEGER, data BLOB, PRIMARY KEY (z, x, y)) WITHOUT ROWID;
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
`);
const insArea = db.prepare('INSERT OR REPLACE INTO area VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
const insGeom = db.prepare('INSERT INTO area_geom VALUES (?,?,?,?)');
const insGeo = db.prepare('INSERT INTO area_geo VALUES (?,?,?,?,?)');
const insTile = db.prepare('INSERT INTO tiles VALUES (?,?,?,?)');
const insMeta = db.prepare('INSERT INTO meta VALUES (?,?)');

const seen = new Set();
let geomId = 0;
const layers = { region: [], province: [], citymun: [], barangay: [], barangay_label: [] };
const counts = {};

/** One shape from the boundary files -> area row (+ polygon for point lookups, + tile feature). */
function addShape(feature, codeKey, nameKey, tileLayer, keepGeom) {
  const p = feature.properties;
  const code = code10(p[codeKey]);
  if (seen.has(code)) return;
  seen.add(code);
  const official = psgc.get(code);
  const level = official?.level || LEVELS[p.geo_level] || 'barangay';
  const name = official?.name || p[nameKey];
  const [lon, lat] = labelPoint(feature.geometry);
  const b = bboxOf(feature.geometry);
  const parent = (k) => (p[k] && codeKey !== k ? code10(p[k]) : null);
  insArea.run(code, level, name, parent('adm1_psgc'), parent('adm2_psgc'), parent('adm3_psgc'),
    official?.pop ?? null, official?.cityClass ?? null, official?.income ?? null, official?.urban ?? null, official?.old ?? null,
    p.area_km2 ?? null, round(lon), round(lat), b[0], b[1], b[2], b[3], 1);
  counts[level] = (counts[level] || 0) + 1;
  if (keepGeom) {
    const coords = polygonsOf(feature.geometry).map((poly) => poly.map((ring) => ring.map(([x, y]) => [round(x), round(y)])));
    insGeom.run(++geomId, code, keepGeom, zlib.gzipSync(JSON.stringify(coords)));
    insGeo.run(geomId, b[0], b[2], b[1], b[3]);
  }
  const props = { code, name, level };
  layers[tileLayer].push({ type: 'Feature', properties: props, geometry: feature.geometry });
  if (tileLayer === 'barangay' && level === 'barangay') layers.barangay_label.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [lon, lat] } });
}

db.exec('BEGIN');
for (const f of readFeatures('country', /^country\./)) addShape(f, 'adm1_psgc', 'adm1_en', 'region', null);
for (const f of readFeatures('regions', /^provdists-region-/)) addShape(f, 'adm2_psgc', 'adm2_en', 'province', null);
for (const f of readFeatures('provdists', /^municities-provdist-/)) addShape(f, 'adm3_psgc', 'adm3_en', 'citymun', 'citymun');
lap(`regions, provinces/districts, cities/municipalities read (${seen.size})`);
// Sub-municipalities (Manila's districts) overlap their own barangays: keep them as areas, but only
// barangays take part in point lookups and in the barangay tile layer.
for (const f of readFeatures('municities', /^bgysubmuns-municity-/)) {
  if (f.properties.geo_level === 'Bgy') addShape(f, 'adm4_psgc', 'adm4_en', 'barangay', 'barangay');
  else {
    const code = code10(f.properties.adm4_psgc);
    if (seen.has(code)) continue;
    seen.add(code);
    const o = psgc.get(code);
    const [lon, lat] = labelPoint(f.geometry);
    const b = bboxOf(f.geometry);
    insArea.run(code, o?.level || 'submunicipality', o?.name || f.properties.adm4_en, code10(f.properties.adm1_psgc), code10(f.properties.adm2_psgc), code10(f.properties.adm3_psgc),
      o?.pop ?? null, null, null, null, o?.old ?? null, f.properties.area_km2 ?? null, round(lon), round(lat), b[0], b[1], b[2], b[3], 1);
    counts.submunicipality = (counts.submunicipality || 0) + 1;
  }
}
// PSGC areas that have no shape (a few recently created barangays): still listed, with parents from the code
let shapeless = 0;
for (const [code, o] of psgc) {
  if (seen.has(code)) continue;
  const reg = `${code.slice(0, 2)}00000000`;
  const prov = `${code.slice(0, 5)}00000`;
  const cm = `${code.slice(0, 7)}000`;
  insArea.run(code, o.level, o.name, o.level === 'region' ? null : reg, ['region', 'province', 'district'].includes(o.level) ? null : prov,
    o.level === 'barangay' || o.level === 'submunicipality' ? cm : null, o.pop, o.cityClass, o.income, o.urban, o.old, null, null, null, null, null, null, null, 0);
  shapeless++;
}
db.exec('COMMIT');
lap(`areas stored: ${JSON.stringify(counts)}; ${shapeless} PSGC areas without a shape`);

// ---------- vector tiles ----------
// Every layer goes down to the same maximum zoom (a layer missing from deeper tiles would vanish
// when zooming in); barangays only start at zoom 12, where a tile holds a manageable number.
const MAXZOOM = 13;
const MIN = { region: 4, province: 5, citymun: 7, barangay: 12, barangay_label: 12 };
const indexes = {};
for (const [name, features] of Object.entries(layers)) {
  indexes[name] = geojsonvt({ type: 'FeatureCollection', features }, { maxZoom: MAXZOOM, indexMaxZoom: MAXZOOM, indexMaxPoints: 0, tolerance: 3, buffer: 64, extent: 4096 });
  layers[name] = null; // free memory as we go
  lap(`tile index for ${name}: ${features.length} features`);
}
const wanted = new Map(); // "z/x/y" -> [z, x, y]
for (const [name, index] of Object.entries(indexes)) {
  for (const { z, x, y } of index.tileCoords) if (z >= MIN[name] && z <= MAXZOOM) wanted.set(`${z}/${x}/${y}`, [z, x, y]);
}
db.exec('BEGIN');
let tiles = 0, bytes = 0, biggest = 0;
for (const [z, x, y] of wanted.values()) {
  const content = {};
  for (const [name, index] of Object.entries(indexes)) {
    if (z < MIN[name]) continue;
    const t = index.getTile(z, x, y);
    if (t?.features?.length) content[name] = t;
  }
  if (!Object.keys(content).length) continue;
  const data = zlib.gzipSync(vtpbf.fromGeojsonVt(content, { version: 2 }), { level: 9 });
  insTile.run(z, x, y, data);
  tiles++; bytes += data.length; if (data.length > biggest) biggest = data.length;
}
db.exec('COMMIT');
lap(`${tiles} tiles, ${(bytes / 1e6).toFixed(1)} MB, largest ${(biggest / 1024).toFixed(0)} KB`);

insMeta.run('built_at', new Date().toISOString());
insMeta.run('psgc_release', PSGC_RELEASE);
insMeta.run('boundaries_release', `philippines-json-maps ${MAPS_RELEASE}`);
insMeta.run('counts', JSON.stringify(counts));
insMeta.run('minzoom', '4');
insMeta.run('maxzoom', String(MAXZOOM));
insMeta.run('attribution', 'Boundaries (indicative): NAMRIA and PSA via OCHA, CC BY-IGO · PSGC: Philippine Statistics Authority');
db.exec('VACUUM');
db.close();
fs.renameSync(tmp, out);
fs.rmSync(workDir, { recursive: true, force: true });
lap(`Admin data ready: ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
