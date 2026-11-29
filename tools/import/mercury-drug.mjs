#!/usr/bin/env node
// Turns the Mercury Drug branch register (CSV files, one row per store) into a WAVHub places import
// file, giving each branch the best position available:
//
//   1. the store's own point when the register has it to the building or the street, or
//   2. the position of the matching "Mercury Drug" already in the map data (OpenStreetMap), found by
//      distance plus street / barangay names - this rescues rows the register only knows to the
//      barangay or the town centre, or
//   3. the register's rough point, marked "approximate" and kept staff-only until someone drags the
//      pin to the right spot.
//
// Usage: node tools/import/mercury-drug.mjs <register.csv>... [--out file.csv]
// Needs data/dist/search.db (the search index). Output columns are the ones the staff "Import CSV"
// button in the map understands: ref,name,category,address,phone,website,hours,notes,lat,lon,visibility
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const outFile = outAt >= 0 ? args.splice(outAt, 2)[1] : path.join(root, 'data', 'tmp', 'mercury-drug-import.csv');
if (!args.length) { console.error('Give at least one register CSV file'); process.exit(1); }

function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };

// ---------- register ----------
const stores = [];
for (const file of args) {
  const table = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const head = table[0].map((h) => h.trim());
  for (const r of table.slice(1)) if (r.length > 5) stores.push(Object.fromEntries(head.map((k, i) => [k, (r[i] ?? '').trim()])));
}

// ---------- name matching ----------
const ABBR = { st: 'street', ave: 'avenue', av: 'avenue', blvd: 'boulevard', rd: 'road', hiway: 'highway', hway: 'highway', hwy: 'highway', natl: 'national', ext: 'extension', gen: 'general', sto: 'santo', sta: 'santa', brgy: 'barangay', cor: 'corner', dr: 'drive' };
const GENERIC = new Set(['street', 'avenue', 'boulevard', 'road', 'highway', 'national', 'extension', 'drive', 'corner', 'barangay', 'city', 'the', 'of', 'and', 'de', 'del', 'la', 'san', 'santo', 'santa', 'poblacion', 'district', 'zone', 'purok', 'north', 'south', 'east', 'west', 'old', 'new', 'i', 'ii', 'iii', 'iv', 'v']);
const tokens = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').split(' ')
  .map((t) => ABBR[t] || t).filter((t) => t.length > 1 && !GENERIC.has(t) && !/^\d+$/.test(t));
/** Do the distinctive words of `needle` all appear in the haystack words? (needs at least one such word) */
const within = (needle, hay) => { const n = tokens(needle); return n.length > 0 && n.every((t) => hay.has(t)); };
const meters = (lon1, lat1, lon2, lat2) => { const k = Math.cos((lat1 * Math.PI) / 180) * 111320; return Math.hypot((lon1 - lon2) * k, (lat1 - lat2) * 111320); };

// ---------- Mercury Drug stores already in the map data ----------
const db = new DatabaseSync(path.join(root, 'data', 'dist', 'search.db'), { readOnly: true });
const osm = db.prepare(`SELECT id, osm, name, alt, street, barangay, city, lon, lat FROM place
  WHERE name LIKE '%mercury%' AND key IN ('amenity','shop','healthcare') AND name NOT LIKE '%hardware%' AND name NOT LIKE '%office%'`).all();

// how far away a map point may be and still be "the same store", by how well the register knows the spot
const REACH = {
  Building: { any: 150, street: 400, brgy: 250 },
  Street: { any: 250, street: 1200, brgy: 500 },
  Barangay: { any: 120, street: 2500, brgy: 1500 },
  'Town centre only': { any: 0, street: 5000, brgy: 3000 },
};
const pairs = [];
for (const s of stores) {
  s.lon = Number(s.longitude); s.lat = Number(s.latitude);
  s.ok = Number.isFinite(s.lon) && Number.isFinite(s.lat) && s.lon !== 0 && s.lat !== 0;
  const reach = REACH[s.coordinate_precision];
  if (!s.ok || !reach) continue;
  const hay = new Set(tokens(`${s.branch_name} ${s.street_address} ${s.barangay} ${s.venue_name}`));
  for (const o of osm) {
    const d = meters(s.lon, s.lat, o.lon, o.lat);
    if (d > 5000) continue;
    const street = within(o.street, hay) || within(String(o.name).replace(/mercury|drugs?(tore)?|store/gi, ''), hay);
    const brgy = within(o.barangay, hay);
    const limit = Math.max(reach.any, street ? reach.street : 0, brgy ? reach.brgy : 0);
    if (d > limit) continue;
    pairs.push({ s, o, d, how: street ? 'street name' : brgy ? 'barangay name' : 'distance', cost: d - (street ? 4000 : 0) - (brgy ? 1500 : 0) });
  }
}
pairs.sort((a, b) => a.cost - b.cost);
const usedOsm = new Set();
for (const p of pairs) {
  if (p.s.match || usedOsm.has(p.o.id)) continue;
  p.s.match = p;
  usedOsm.add(p.o.id);
}

// ---------- output ----------
const rows = [];
const tally = { 'own point (building/street)': 0, 'matched to the map data': 0, 'approximate (staff-only)': 0, skipped: 0 };
for (const s of stores) {
  if (!s.ok || /^closed/i.test(s.branch_status)) { tally.skipped++; continue; }
  const exactOwn = s.coordinate_precision === 'Building';
  let lon = s.lon, lat = s.lat, where, visibility = 'public';
  if (s.match && !(exactOwn && s.match.d > 60)) { lon = s.match.o.lon; lat = s.match.o.lat; where = null; tally['matched to the map data']++; }
  else if (exactOwn || s.coordinate_precision === 'Street') { where = null; tally['own point (building/street)']++; }
  else { where = `APPROXIMATE position (${s.coordinate_precision.toLowerCase()}): drag the pin to the store, then set it to public.`; visibility = 'staff'; tally['approximate (staff-only)']++; }
  if (!/^active$/i.test(s.branch_status)) visibility = 'staff';
  const address = /^not found$/i.test(s.street_address) || !s.street_address
    ? [s.barangay, s.city_municipality, s.province].filter(Boolean).join(', ') : s.street_address;
  const notes = [
    `Store no. ${s.store_no}`, s.store_format, s.store_type + (s.venue_name ? ` (${s.venue_name})` : ''),
    /^active$/i.test(s.branch_status) ? null : `Status: ${s.branch_status}`, where,
  ].filter(Boolean).join(' · ');
  rows.push({ ref: `mercury-${s.store_no}`, name: `Mercury Drug ${s.branch_name}`, category: 'Pharmacy', address, phone: '', website: 'https://www.mercurydrug.com', hours: s.opening_hours, notes, lat: lat.toFixed(6), lon: lon.toFixed(6), visibility });
}
// stores that still share one exact point (several branches known only to the same town centre):
// spread them a little so every pin can be picked up
const at = new Map();
for (const r of rows) { const k = `${r.lat},${r.lon}`; (at.get(k) || at.set(k, []).get(k)).push(r); }
for (const group of at.values()) {
  if (group.length < 2) continue;
  group.forEach((r, i) => { const a = (i / group.length) * 2 * Math.PI; r.lat = (Number(r.lat) + 0.00035 * Math.sin(a)).toFixed(6); r.lon = (Number(r.lon) + 0.00035 * Math.cos(a)).toFixed(6); });
}
const cols = ['ref', 'name', 'category', 'address', 'phone', 'website', 'hours', 'notes', 'lat', 'lon', 'visibility'];
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `﻿${cols.join(',')}\n${rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')).join('\n')}\n`);
console.log(`${stores.length} register rows, ${osm.length} Mercury Drug points in the map data`);
console.log(tally);
console.log(`public ${rows.filter((r) => r.visibility === 'public').length}, staff-only ${rows.filter((r) => r.visibility === 'staff').length}`);
console.log(`Wrote ${rows.length} places to ${outFile}`);
