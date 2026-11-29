// Official administrative areas of the Philippines (region > province/district > city/municipality >
// barangay) with their PSGC codes, from admin.db built by tools/admin/build.mjs.
// Boundaries: NAMRIA and PSA via OCHA (CC BY-IGO), indicative only. Codes and population: PSA.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const COLS = 'code, level, name, region, province, citymun, population, city_class, income_class, urban_rural, old_code, area_km2, lon, lat, min_lon, min_lat, max_lon, max_lat, has_shape';
const RANK = "CASE level WHEN 'region' THEN 0 WHEN 'province' THEN 1 WHEN 'district' THEN 1 WHEN 'city' THEN 2 WHEN 'municipality' THEN 3 WHEN 'submunicipality' THEN 4 ELSE 5 END";

function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** polygons: [polygon[ring[[lon,lat]]]] - inside the outer ring and not inside a hole */
const inPolygons = (lon, lat, polygons) => polygons.some((poly) => inRing(lon, lat, poly[0]) && !poly.slice(1).some((hole) => inRing(lon, lat, hole)));

export class Areas {
  constructor(file) {
    this.file = file;
    this.db = null;
    this.meta = {};
    this.shapes = new Map(); // small cache of unpacked polygons
  }

  get ready() { return !!this.db; }

  open() {
    if (!fs.existsSync(this.file)) return false;
    this.close();
    this.db = new DatabaseSync(this.file, { readOnly: true });
    this.db.exec('PRAGMA mmap_size = 134217728; PRAGMA cache_size = -8000;');
    for (const { k, v } of this.db.prepare('SELECT k, v FROM meta').all()) this.meta[k] = v;
    this.q = {
      tile: this.db.prepare('SELECT data FROM tiles WHERE z = ? AND x = ? AND y = ?'),
      get: this.db.prepare(`SELECT ${COLS} FROM area WHERE code = ?`),
      candidates: this.db.prepare(`SELECT g.id, g.code, g.kind FROM area_geo r JOIN area_geom g ON g.id = r.id
        WHERE r.min_lon <= ?1 AND r.max_lon >= ?1 AND r.min_lat <= ?2 AND r.max_lat >= ?2`),
      geom: this.db.prepare('SELECT geom FROM area_geom WHERE id = ?'),
      // ?1 = %text%, ?2 = text% ; the PSGC writes cities as "City of X", so "X" must find them too.
      // Order: exact name, then names that start with the text, bigger kinds of area first, then population.
      search: this.db.prepare(`SELECT ${COLS} FROM area WHERE name LIKE ?1 ESCAPE '\\' AND (?4 IS NULL OR level = ?4)
        ORDER BY (name LIKE ?5 ESCAPE '\\' OR name LIKE 'City of ' || ?5 ESCAPE '\\') DESC,
          (name LIKE ?2 ESCAPE '\\' OR name LIKE 'City of ' || ?2 ESCAPE '\\') DESC, ${RANK}, population DESC LIMIT ?3`),
      // "poblacion makati": an area whose name matches the first words, inside a city or province matching the rest
      searchIn: this.db.prepare(`SELECT ${COLS.split(', ').map((c) => `a.${c}`).join(', ')} FROM area a
        JOIN area p ON p.code IN (a.citymun, a.province)
        WHERE a.name LIKE ?1 ESCAPE '\\' AND p.name LIKE ?2 ESCAPE '\\' AND (?4 IS NULL OR a.level = ?4)
        GROUP BY a.code ORDER BY (a.name LIKE ?5 ESCAPE '\\') DESC, a.population DESC LIMIT ?3`),
      children: this.db.prepare(`SELECT ${COLS} FROM area WHERE (citymun = ?1 AND level IN ('barangay','submunicipality'))
        OR (province = ?1 AND level IN ('city','municipality')) OR (region = ?1 AND level IN ('province','district'))
        ORDER BY ${RANK}, name COLLATE NOCASE LIMIT 2500`),
    };
    return true;
  }

  close() {
    if (this.db) this.db.close();
    this.db = null;
    this.shapes.clear();
  }

  get info() {
    return this.db ? {
      minzoom: Number(this.meta.minzoom) || 4, maxzoom: Number(this.meta.maxzoom) || 13,
      psgc_release: this.meta.psgc_release, boundaries_release: this.meta.boundaries_release, built_at: this.meta.built_at,
      counts: JSON.parse(this.meta.counts || '{}'), attribution: this.meta.attribution,
    } : null;
  }

  tilejson(baseUrl) {
    return {
      tilejson: '3.0.0', name: 'Philippine administrative boundaries (PSGC)', scheme: 'xyz',
      tiles: [`${baseUrl}/boundaries/{z}/{x}/{y}.pbf`], minzoom: this.info.minzoom, maxzoom: this.info.maxzoom,
      bounds: [116.0, 4.2, 127.0, 21.5], attribution: 'Boundaries: NAMRIA, PSA via OCHA',
      vector_layers: ['region', 'province', 'citymun', 'barangay', 'barangay_label'].map((id) => ({ id, fields: { code: 'String', name: 'String', level: 'String' } })),
    };
  }

  tile(z, x, y) { return this.q.tile.get(z, x, y)?.data || null; }

  shape(row) {
    return {
      code: row.code, level: row.level, name: row.name, population: row.population, city_class: row.city_class,
      income_class: row.income_class, urban_rural: row.urban_rural, old_code: row.old_code, area_km2: row.area_km2,
      center: row.lon != null ? [row.lon, row.lat] : null,
      bbox: row.min_lon != null ? [row.min_lon, row.min_lat, row.max_lon, row.max_lat] : null,
      region: row.region, province: row.province, citymun: row.citymun,
    };
  }

  /** The area and the areas it belongs to: { barangay, citymun, province, region } (whichever apply). */
  chain(row) {
    const brief = (code) => { const r = code && this.q.get.get(code); return r ? { code: r.code, name: r.name, level: r.level, population: r.population } : null; };
    const out = { region: brief(row.region), province: brief(row.province), citymun: brief(row.citymun) };
    const self = { code: row.code, name: row.name, level: row.level, population: row.population };
    if (row.level === 'region') out.region = self;
    else if (row.level === 'province' || row.level === 'district') out.province = self;
    else if (row.level === 'city' || row.level === 'municipality') out.citymun = self;
    else if (row.level === 'barangay') out.barangay = self;
    // a city or municipality that is its own "province" entry (e.g. independent cities) is not repeated
    if (out.province && out.citymun && out.province.code === out.citymun.code) out.province = null;
    return out;
  }

  get(code) {
    const row = this.db && this.q.get.get(code);
    return row ? { ...this.shape(row), within: this.chain(row) } : null;
  }

  children(code) { return this.q.children.all(code).map((r) => this.shape(r)); }

  polygons(id) {
    let p = this.shapes.get(id);
    if (!p) {
      p = JSON.parse(zlib.gunzipSync(Buffer.from(this.q.geom.get(id).geom)).toString());
      if (this.shapes.size >= 120) this.shapes.delete(this.shapes.keys().next().value); // drop the oldest
      this.shapes.set(id, p);
    }
    return p;
  }

  /** Which barangay / city / province / region is this point in? null when outside every boundary (sea). */
  locate(lon, lat) {
    if (!this.db) return null;
    const hits = this.q.candidates.all(lon, lat);
    // barangays first; the city/municipality shape covers the few gaps between barangay shapes
    for (const kind of ['barangay', 'citymun']) {
      for (const c of hits) {
        if (c.kind !== kind || !inPolygons(lon, lat, this.polygons(c.id))) continue;
        const row = this.q.get.get(c.code);
        if (row) return { ...this.chain(row), code: row.code };
      }
    }
    return null;
  }

  search(text, { limit = 20, level } = {}) {
    const esc = (s) => s.replace(/[\\%_]/g, '\\$&');
    const clean = text.replace(/[,]+/g, ' ').replace(/\s+/g, ' ').trim();
    let rows = this.q.search.all(`%${esc(clean)}%`, `${esc(clean)}%`, limit, level ?? null, esc(clean));
    const words = clean.split(' ').slice(0, 6);
    for (let i = words.length - 1; i >= 1 && rows.length < limit; i--) {
      const name = esc(words.slice(0, i).join(' ')), parent = esc(words.slice(i).join(' '));
      const more = this.q.searchIn.all(`%${name}%`, `%${parent}%`, limit - rows.length, level ?? null, name);
      rows = rows.concat(more.filter((m) => !rows.some((r) => r.code === m.code)));
    }
    return rows.map((r) => ({ ...this.shape(r), within: this.chain(r) }));
  }
}
