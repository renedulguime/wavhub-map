#!/usr/bin/env node
// Builds dist/search.db: WAVHub's own geocoder index (full-text + spatial) for the Philippines.
// Input: the Photon/Nominatim preprocessed OSM dump for PH (addresses already resolved: street, barangay, city, province).
// Usage: node scripts/build-search.mjs [--refresh]
//
// Rows are stored most-important-first (id 1 = most important place). The server relies on that:
// a full-text query without ORDER BY returns matches in id order, so it can stop after the first few
// hundred matches and still have the best candidates, instead of scoring every match of a common word.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { root, arg, download, PHOTON_DUMP_URL } from './common.mjs';
import { CATEGORY_WORDS } from '../services/map/src/categories.js';
import { cellOf } from '../services/map/src/cells.js';

const sources = path.join(root, 'data', 'sources');
const dist = path.join(root, 'data', 'dist');
const dump = path.join(sources, 'photon-ph.jsonl.zst');
const out = path.join(dist, 'search.db');
const tmp = `${out}.tmp`;

fs.mkdirSync(dist, { recursive: true });
await download(PHOTON_DUMP_URL, dump, { force: !!arg('refresh') });
fs.rmSync(tmp, { force: true });

const PLACE_COLS = 'osm, key, value, type, name, name_en, alt, housenumber, street, barangay, city, province, region, postcode, lon, lat, importance, extra';

const db = new DatabaseSync(tmp);
db.exec(`
  PRAGMA journal_mode = OFF;
  PRAGMA synchronous = OFF;
  PRAGMA page_size = 4096;
  PRAGMA temp_store = FILE;
  CREATE TABLE place (
    id INTEGER PRIMARY KEY,     -- ordered by importance: 1 = most important
    osm TEXT NOT NULL,          -- N123 / W123 / R123
    key TEXT, value TEXT,       -- OSM main tag, e.g. amenity=hospital
    type TEXT,                  -- house, street, locality, district, city, county, state, other
    name TEXT, name_en TEXT,
    alt TEXT,                   -- other names (alt, old, short, local languages), " | " separated
    housenumber TEXT, street TEXT,
    barangay TEXT, city TEXT, province TEXT, region TEXT, postcode TEXT,
    lon REAL NOT NULL, lat REAL NOT NULL,
    importance REAL NOT NULL DEFAULT 0,
    extra TEXT                  -- JSON: phone, website, opening_hours, ...
  );
  -- staging: same columns plus the text that goes into the full-text index
  CREATE TABLE raw (
    rid INTEGER PRIMARY KEY, ${PLACE_COLS.replaceAll(',', ' ,')},
    f_names TEXT, f_address TEXT, f_category TEXT, f_cell TEXT
  );
  CREATE VIRTUAL TABLE place_fts USING fts5(
    names, address, category, cell,
    content='',
    tokenize = "unicode61 remove_diacritics 2",
    prefix = '2 3 4'
  );
  CREATE VIRTUAL TABLE place_geo USING rtree(id, min_lon, max_lon, min_lat, max_lat);
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
`);

const insRaw = db.prepare(`INSERT INTO raw (${PLACE_COLS}, f_names, f_address, f_category, f_cell)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insMeta = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');

const KEEP_EXTRA = ['phone', 'contact:phone', 'website', 'contact:website', 'opening_hours', 'email', 'brand', 'operator', 'cuisine', 'wheelchair', 'level', 'addr:floor',
  // photos and descriptions: Wikipedia / Wikidata / Wikimedia Commons links, and a street-level photo id
  'wikidata', 'wikipedia', 'wikimedia_commons', 'image', 'mapillary'];
const first = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || null;

let count = 0;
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

    const nameEn = first(n['name:en']);
    const street = first(a.street, a.place);
    const barangay = first(a.neighbourhood, a.suburb, a.quarter, a.district, a.locality);
    const city = first(a.city, a.town, a.village, a.municipality);
    const province = first(a.state, a.county);
    const region = Array.isArray(a.other) ? a.other.find((x) => !/^PH-/.test(x) && !/District$/.test(x)) || null : null;

    const extras = {};
    for (const k of KEEP_EXTRA) if (p.extra?.[k]) extras[k] = p.extra[k];

    // every name variant (official, alt, old, short, local languages) is searchable
    const names = new Set();
    for (const v of Object.values(n)) if (typeof v === 'string') names.add(v);
    for (const k of ['alt_name:fil', 'alt_name:en', 'old_name', 'short_name', 'brand']) if (p.extra?.[k]) names.add(p.extra[k]);
    const alt = [...names].filter((v) => v !== name && v !== nameEn && /^[\p{Script=Latin}\p{N}\p{P}\p{Zs}]+$/u.test(v));
    if (housenumber) names.add(housenumber);

    const addrParts = new Set([street, barangay, city, province, region, p.postcode, a.county, a['city:en'], a['state:en'], a['state:tl'], a['city:tl']].filter(Boolean));
    const cat = [p.osm_key, p.osm_value, ...(CATEGORY_WORDS[`${p.osm_key}=${p.osm_value}`] || CATEGORY_WORDS[p.osm_value] || [])]
      .filter(Boolean).join(' ').replaceAll('_', ' ');

    insRaw.run(
      `${p.object_type}${p.object_id}`, p.osm_key || null, p.osm_value || null, p.address_type || null,
      name, nameEn, alt.length ? alt.join(' | ') : null, housenumber, street, barangay, city, province, region, p.postcode || null,
      lon, lat, p.importance || 0, Object.keys(extras).length ? JSON.stringify(extras) : null,
      [...names].join(' | '), [...addrParts].join(' | '), cat, cellOf(lon, lat),
    );
    count++;
    if (count % 100000 === 0) {
      db.exec('COMMIT; BEGIN');
      console.log(`  ${count.toLocaleString()} places read`);
    }
  }
}
db.exec('COMMIT');

console.log('Sorting by importance and indexing...');
db.exec(`
  BEGIN;
  INSERT INTO place (${PLACE_COLS}) SELECT ${PLACE_COLS} FROM raw ORDER BY importance DESC, rid;
  INSERT INTO place_fts (rowid, names, address, category, cell)
    SELECT row_number() OVER (ORDER BY importance DESC, rid), f_names, f_address, f_category, f_cell FROM raw ORDER BY importance DESC, rid;
  INSERT INTO place_geo SELECT id, lon, lon, lat, lat FROM place;
  DROP TABLE raw;
  CREATE INDEX place_value ON place(value);
  COMMIT;
  INSERT INTO place_fts(place_fts) VALUES('optimize');
`);
insMeta.run('osm_timestamp', timestamp || '');
insMeta.run('built_at', new Date().toISOString());
insMeta.run('places', String(count));
insMeta.run('schema', '2'); // 2 = importance-ordered ids + cell column
db.exec('VACUUM');
db.close();

fs.renameSync(tmp, out);
console.log(`Search index ready: ${out} — ${count.toLocaleString()} places (${skipped.toLocaleString()} skipped), ${(fs.statSync(out).size / 1e6).toFixed(1)} MB, OSM data as of ${timestamp}`);
