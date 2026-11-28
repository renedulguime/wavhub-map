#!/usr/bin/env node
// Builds dist/search.db: WAVHub's own geocoder index (full-text + spatial) for the Philippines.
// Input: the Photon/Nominatim preprocessed OSM dump for PH (addresses already resolved: street, barangay, city, province).
// Usage: node scripts/build-search.mjs [--refresh]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { root, arg, download, PHOTON_DUMP_URL } from './common.mjs';
import { CATEGORY_WORDS } from '../services/map/src/categories.js';

const sources = path.join(root, 'data', 'sources');
const dist = path.join(root, 'data', 'dist');
const dump = path.join(sources, 'photon-ph.jsonl.zst');
const out = path.join(dist, 'search.db');
const tmp = `${out}.tmp`;

fs.mkdirSync(dist, { recursive: true });
await download(PHOTON_DUMP_URL, dump, { force: !!arg('refresh') });
fs.rmSync(tmp, { force: true });

const db = new DatabaseSync(tmp);
db.exec(`
  PRAGMA journal_mode = OFF;
  PRAGMA synchronous = OFF;
  PRAGMA page_size = 4096;
  CREATE TABLE place (
    id INTEGER PRIMARY KEY,
    osm TEXT NOT NULL,          -- N123 / W123 / R123
    key TEXT, value TEXT,       -- OSM main tag, e.g. amenity=hospital
    type TEXT,                  -- house, street, locality, district, city, county, state, other
    name TEXT, name_en TEXT,
    housenumber TEXT, street TEXT,
    barangay TEXT, city TEXT, province TEXT, region TEXT, postcode TEXT,
    lon REAL NOT NULL, lat REAL NOT NULL,
    importance REAL NOT NULL DEFAULT 0,
    extra TEXT                  -- JSON: phone, website, opening_hours, ...
  );
  CREATE VIRTUAL TABLE place_fts USING fts5(
    names, address, category,
    content='', contentless_delete=1,
    tokenize = "unicode61 remove_diacritics 2",
    prefix = '1 2 3 4'
  );
  CREATE VIRTUAL TABLE place_geo USING rtree(id, min_lon, max_lon, min_lat, max_lat);
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
`);

const insPlace = db.prepare(`INSERT INTO place
  (id, osm, key, value, type, name, name_en, housenumber, street, barangay, city, province, region, postcode, lon, lat, importance, extra)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insFts = db.prepare('INSERT INTO place_fts (rowid, names, address, category) VALUES (?,?,?,?)');
const insGeo = db.prepare('INSERT INTO place_geo VALUES (?,?,?,?,?)');
const insMeta = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');

const KEEP_EXTRA = ['phone', 'contact:phone', 'website', 'contact:website', 'opening_hours', 'email', 'brand', 'operator', 'cuisine', 'wheelchair', 'level', 'addr:floor'];

const first = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || null;

let id = 0;
let skipped = 0;
let timestamp = null;
db.exec('BEGIN');

const input = fs.createReadStream(dump).pipe(zlib.createZstdDecompress());
const lines = readline.createInterface({ input, crlfDelay: Infinity });

for await (const line of lines) {
  if (!line) continue;
  const rec = JSON.parse(line);
  if (rec.type === 'NominatimDumpFile') {
    timestamp = rec.content?.data_timestamp || null;
    continue;
  }
  if (rec.type !== 'Place') continue;
  for (const p of rec.content) {
    if (p.country_code && p.country_code !== 'ph') { skipped++; continue; }
    const n = p.name || {};
    const a = p.address || {};
    const housenumber = first(p.housenumber, a.housenumber);
    const name = first(n.name, n['name:en'], n['name:fil'], n['name:tl']);
    if (!name && !housenumber) { skipped++; continue; }
    const [lon, lat] = p.centroid || [];
    if (typeof lon !== 'number' || typeof lat !== 'number') { skipped++; continue; }

    const street = first(a.street, a.place);
    const barangay = first(a.neighbourhood, a.suburb, a.quarter, a.district, a.locality);
    const city = first(a.city, a.town, a.village, a.municipality);
    const province = first(a.state, a.county);
    const region = Array.isArray(a.other) ? a.other.find((x) => !/^PH-/.test(x) && !/District$/.test(x)) || null : null;

    const extras = {};
    for (const k of KEEP_EXTRA) if (p.extra?.[k]) extras[k] = p.extra[k];

    id++;
    insPlace.run(
      id, `${p.object_type}${p.object_id}`, p.osm_key || null, p.osm_value || null, p.address_type || null,
      name, first(n['name:en']), housenumber, street, barangay, city, province, region, p.postcode || null,
      lon, lat, p.importance || 0, Object.keys(extras).length ? JSON.stringify(extras) : null,
    );

    // every name variant (official, alt, old, short, local languages) is searchable
    const names = new Set();
    for (const [k, v] of Object.entries(n)) if (typeof v === 'string') names.add(v);
    for (const k of ['alt_name:fil', 'alt_name:en', 'old_name', 'short_name', 'brand']) if (p.extra?.[k]) names.add(p.extra[k]);
    if (housenumber) names.add(housenumber);

    const addrParts = new Set([street, barangay, city, province, region, p.postcode, a.county, a['city:en'], a['state:en'], a['state:tl'], a['city:tl']].filter(Boolean));
    const cat = [p.osm_key, p.osm_value, ...(CATEGORY_WORDS[`${p.osm_key}=${p.osm_value}`] || CATEGORY_WORDS[p.osm_value] || [])]
      .filter(Boolean).join(' ').replaceAll('_', ' ');

    insFts.run(id, [...names].join(' | '), [...addrParts].join(' | '), cat);
    insGeo.run(id, lon, lon, lat, lat);

    if (id % 100000 === 0) {
      db.exec('COMMIT; BEGIN');
      console.log(`  ${id.toLocaleString()} places indexed`);
    }
  }
}
db.exec('COMMIT');

console.log('Optimising index...');
db.exec(`
  CREATE INDEX place_value ON place(value);
  INSERT INTO place_fts(place_fts) VALUES('optimize');
`);
insMeta.run('osm_timestamp', timestamp || '');
insMeta.run('built_at', new Date().toISOString());
insMeta.run('places', String(id));
db.exec('VACUUM');
db.close();

fs.renameSync(tmp, out);
console.log(`Search index ready: ${out} — ${id.toLocaleString()} places (${skipped.toLocaleString()} skipped), ${(fs.statSync(out).size / 1e6).toFixed(1)} MB, OSM data as of ${timestamp}`);
