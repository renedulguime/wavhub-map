// WAVHub geocoder: forward search, autocomplete, reverse geocoding and nearby-category lookup
// on top of search.db (SQLite FTS5 + R-tree). Read-only, memory-mapped, low RAM.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { QUICK_CATEGORIES } from './categories.js';

const TYPE_BOOST = { state: 1.2, county: 1.0, city: 1.1, district: 0.6, locality: 0.5, street: 0.15, house: 0.1, other: 0.3 };
const DEG = Math.PI / 180;

export function distanceMeters(lon1, lat1, lon2, lat2) {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(a));
}

function ftsQuery(text) {
  const tokens = text
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 8);
  if (!tokens.length) return null;
  // every token is a prefix match, so "sm meg" finds "SM Megamall" while typing
  return tokens.map((t) => `"${t}"*`).join(' ');
}

export class SearchIndex {
  constructor(file) {
    this.file = file;
    this.db = null;
    this.meta = {};
  }

  open() {
    if (!fs.existsSync(this.file)) return false;
    this.close();
    this.db = new DatabaseSync(this.file, { readOnly: true });
    this.db.exec('PRAGMA mmap_size = 268435456; PRAGMA cache_size = -16000;');
    for (const { k, v } of this.db.prepare('SELECT k, v FROM meta').all()) this.meta[k] = v;
    this.q = {
      search: this.db.prepare(`
        SELECT p.*, bm25(place_fts, 8.0, 2.0, 3.0) AS score
        FROM place_fts JOIN place p ON p.id = place_fts.rowid
        WHERE place_fts MATCH ? ORDER BY score LIMIT ?`),
      searchNear: this.db.prepare(`
        SELECT p.*, bm25(place_fts, 8.0, 2.0, 3.0) AS score
        FROM place_geo g
        JOIN place_fts ON place_fts.rowid = g.id
        JOIN place p ON p.id = g.id
        WHERE g.min_lon >= ? AND g.max_lon <= ? AND g.min_lat >= ? AND g.max_lat <= ?
          AND place_fts MATCH ?
        ORDER BY score LIMIT ?`),
      box: this.db.prepare(`
        SELECT p.* FROM place_geo g JOIN place p ON p.id = g.id
        WHERE g.min_lon >= ? AND g.max_lon <= ? AND g.min_lat >= ? AND g.max_lat <= ?
        LIMIT 2000`),
      byId: this.db.prepare('SELECT * FROM place WHERE id = ?'),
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

  static format(p, focus) {
    const title = p.name || [p.housenumber, p.street].filter(Boolean).join(' ');
    const line = [p.name && p.housenumber ? `${p.housenumber} ${p.street || ''}`.trim() : p.name ? p.street : null,
      p.barangay, p.city, p.province].filter((v, i, arr) => v && v !== title && arr.indexOf(v) === i);
    const out = {
      id: p.id,
      osm: p.osm,
      name: title,
      address: line.join(', '),
      category: p.key && p.value ? `${p.key}=${p.value}` : null,
      type: p.type,
      housenumber: p.housenumber || undefined,
      street: p.street || undefined,
      barangay: p.barangay || undefined,
      city: p.city || undefined,
      province: p.province || undefined,
      region: p.region || undefined,
      postcode: p.postcode || undefined,
      lon: p.lon,
      lat: p.lat,
    };
    if (p.extra) out.details = JSON.parse(p.extra);
    if (focus) out.distance_m = Math.round(distanceMeters(focus[0], focus[1], p.lon, p.lat));
    return out;
  }

  /** Forward search / autocomplete. focus = [lon, lat] to prefer nearby results. */
  search(text, { limit = 10, focus = null } = {}) {
    if (!this.db) return [];
    const match = ftsQuery(text || '');
    if (!match) return [];
    const rows = new Map();
    try {
      for (const r of this.q.search.all(match, 300)) rows.set(r.id, r);
      if (focus) {
        // second pass inside ~25 km so local streets beat same-named streets elsewhere
        const d = 0.25;
        for (const r of this.q.searchNear.all(focus[0] - d, focus[0] + d, focus[1] - d, focus[1] + d, match, 150)) rows.set(r.id, r);
      }
    } catch {
      return [];
    }
    const scored = [...rows.values()].map((r) => {
      let s = -r.score; // bm25: lower is better
      s += (r.importance || 0) * 25;
      s += TYPE_BOOST[r.type] || 0;
      if (focus) {
        const km = distanceMeters(focus[0], focus[1], r.lon, r.lat) / 1000;
        s += 4 / (1 + km / 3) - Math.log10(1 + km) * 2;
      }
      return { r, s };
    });
    scored.sort((a, b) => b.s - a.s);
    // drop duplicates: a street split into many OSM ways, or the same POI mapped as node + area
    const out = [];
    const seen = new Set();
    for (const { r } of scored) {
      const key = `${r.name || r.housenumber}|${r.street && r.type !== 'street' ? r.street : ''}|${r.barangay || ''}|${r.city || ''}`.toLowerCase();
      const near = out.some((o) => o.name === r.name && Math.abs(o.lat - r.lat) < 0.003 && Math.abs(o.lon - r.lon) < 0.003);
      if (seen.has(key) || near) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out.map((r) => SearchIndex.format(r, focus));
  }

  /** Reverse geocode: nearest address/POI/street to a point, plus its barangay, city and province. */
  reverse(lon, lat) {
    if (!this.db) return null;
    for (const d of [0.0015, 0.005, 0.02, 0.08]) {
      const rows = this.q.box.all(lon - d, lon + d, lat - d, lat + d);
      if (!rows.length) continue;
      let best = null;
      let bestScore = Infinity;
      for (const r of rows) {
        const m = distanceMeters(lon, lat, r.lon, r.lat);
        // prefer house numbers and named POIs over big areas whose centroid happens to be close
        const penalty = r.type === 'house' ? 0 : r.type === 'street' ? 15 : r.type === 'other' || !r.type ? 10 : 400;
        if (m + penalty < bestScore) { best = r; bestScore = m + penalty; }
      }
      if (best) {
        const res = SearchIndex.format(best, [lon, lat]);
        res.query = { lon, lat };
        return res;
      }
    }
    return null;
  }

  /** Nearby places of a quick category (hospital, fuel, atm...) around a point. */
  nearby(lon, lat, category, { radius = 3000, limit = 25 } = {}) {
    if (!this.db) return [];
    const values = QUICK_CATEGORIES[category]?.values || [category];
    const dLat = radius / 111320;
    const dLon = radius / (111320 * Math.cos(lat * DEG));
    const sql = `SELECT p.* FROM place_geo g JOIN place p ON p.id = g.id
      WHERE g.min_lon >= ? AND g.max_lon <= ? AND g.min_lat >= ? AND g.max_lat <= ?
        AND p.value IN (${values.map(() => '?').join(',')})`;
    const rows = this.db.prepare(sql).all(lon - dLon, lon + dLon, lat - dLat, lat + dLat, ...values);
    return rows
      .map((r) => SearchIndex.format(r, [lon, lat]))
      .filter((r) => r.distance_m <= radius)
      .sort((a, b) => a.distance_m - b.distance_m)
      .slice(0, limit);
  }

  get(id) {
    const r = this.db && this.q.byId.get(id);
    return r ? SearchIndex.format(r) : null;
  }
}
