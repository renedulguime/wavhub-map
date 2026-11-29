// WAVHub's own places: branches, client sites, offices... added by staff, not taken from OpenStreetMap.
//
//  - Staff unlock adding/editing with a shared passcode (STAFF_PASSCODE); the browser then holds a
//    signed cookie for 30 days.
//  - Each place is "public" (everyone sees it on the map and in search) or "staff" (only sent to
//    browsers that have unlocked with the passcode).
//  - Stored in the same database as the reviews, so the backups cover them.
import crypto from 'node:crypto';

const STAFF_COOKIE = 'wavmap_staff';
const STAFF_DAYS = 30;
export const PLACE_CATEGORIES = ['Office', 'Branch', 'Client site', 'Project site', 'Store', 'Warehouse', 'Service center', 'Other'];

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

export function registerPlaces(app, config, ctx) {
  const { db, sign, unsign, cookies, sameOrigin, fail } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_place (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, category TEXT, address TEXT, phone TEXT, website TEXT, hours TEXT, notes TEXT,
      lon REAL NOT NULL, lat REAL NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'public',  -- public | staff
      added_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  const q = {
    all: db.prepare('SELECT * FROM custom_place ORDER BY name COLLATE NOCASE LIMIT 5000'),
    publicOnly: db.prepare("SELECT * FROM custom_place WHERE visibility = 'public' ORDER BY name COLLATE NOCASE LIMIT 5000"),
    byId: db.prepare('SELECT * FROM custom_place WHERE id = ?'),
    insert: db.prepare(`INSERT INTO custom_place (name, category, address, phone, website, hours, notes, lon, lat, visibility, added_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    update: db.prepare(`UPDATE custom_place SET name = ?, category = ?, address = ?, phone = ?, website = ?, hours = ?, notes = ?,
      lon = ?, lat = ?, visibility = ?, updated_at = ? WHERE id = ?`),
    del: db.prepare('DELETE FROM custom_place WHERE id = ?'),
    delReviews: db.prepare('DELETE FROM review WHERE place = ?'),
    counts: db.prepare("SELECT COUNT(*) AS total, SUM(visibility = 'public') AS public FROM custom_place"),
  };

  const passcode = String(config.staffPasscode || '');
  const configured = passcode.length >= 8;
  // the cookie carries a fingerprint of the passcode it was unlocked with
  const passTag = crypto.createHmac('sha256', passcode).update('wavmap-staff').digest('hex').slice(0, 16);
  const isStaff = (req) => { const c = configured && unsign(cookies(req)[STAFF_COOKIE]); return !!c && c.staff === true && c.p === passTag; };
  const needStaff = (req, res, next) => (isStaff(req) ? next() : fail(res, 401, 'Unlock staff mode with the staff passcode first'));

  // what the browser gets; "key" is also the id used for reviews of this place
  const shape = (p) => ({
    id: p.id, key: `C${p.id}`, name: p.name, category: p.category, address: p.address, phone: p.phone,
    website: p.website, hours: p.hours, notes: p.notes, lon: p.lon, lat: p.lat, visibility: p.visibility,
    added_by: p.added_by, updated_at: p.updated_at,
  });

  // ---------- staff unlock ----------
  const badTries = new Map(); // slow down passcode guessing: 10 wrong tries per address, then 15 minutes
  app.post('/auth/staff', sameOrigin, (req, res) => {
    if (!configured) return fail(res, 503, 'Set STAFF_PASSCODE (8+ characters) on the server to enable adding places');
    const t = badTries.get(req.ip);
    if (t && t.count >= 10 && Date.now() < t.until) return fail(res, 429, 'Too many wrong passcodes. Try again in 15 minutes.');
    const given = Buffer.from(String(req.body?.passcode || ''));
    const want = Buffer.from(passcode);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      badTries.set(req.ip, { count: (t && Date.now() < t.until ? t.count : 0) + 1, until: Date.now() + 15 * 60e3 });
      if (badTries.size > 5000) badTries.delete(badTries.keys().next().value); // forget the oldest, never the active lockouts
      return fail(res, 401, 'Wrong staff passcode');
    }
    badTries.delete(req.ip);
    const secure = req.secure || req.get('x-forwarded-proto') === 'https';
    res.append('set-cookie', `${STAFF_COOKIE}=${sign({ staff: true, p: passTag, exp: Date.now() + STAFF_DAYS * 86400e3 })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${STAFF_DAYS * 86400}${secure ? '; Secure' : ''}`);
    res.json({ staff: true });
  });
  app.get('/auth/staff', (req, res) => {
    res.set('cache-control', 'no-store');
    res.json({ staff: isStaff(req), configured });
  });
  app.post('/auth/staff/logout', sameOrigin, (req, res) => {
    res.append('set-cookie', `${STAFF_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ staff: false });
  });

  // ---------- places ----------
  app.get('/api/places', (req, res) => {
    res.set('cache-control', 'no-store'); // the answer depends on the staff cookie
    const staff = isStaff(req);
    res.json({ staff, categories: PLACE_CATEGORIES, places: (staff ? q.all : q.publicOnly).all().map(shape) });
  });

  /** Validates the form; returns the cleaned fields or sends a 400 and returns null. */
  function readPlace(req, res) {
    const b = req.body || {};
    const name = clean(b.name, 120);
    const lon = Number(b.lon), lat = Number(b.lat);
    if (!name) { fail(res, 400, 'Give the place a name'); return null; }
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) { fail(res, 400, 'The location is not valid'); return null; }
    let website = clean(b.website, 300);
    if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
    if (website && !/^https?:\/\/[^\s"'<>]+$/i.test(website)) { fail(res, 400, 'The website address is not valid'); return null; }
    return {
      name, category: clean(b.category, 40) || null, address: clean(b.address, 300) || null, phone: clean(b.phone, 60) || null,
      website: website || null, hours: clean(b.hours, 200) || null, notes: clean(b.notes, 1000) || null,
      lon: Math.round(lon * 1e6) / 1e6, lat: Math.round(lat * 1e6) / 1e6,
      visibility: b.visibility === 'staff' ? 'staff' : 'public',
    };
  }

  app.post('/api/places', sameOrigin, needStaff, (req, res) => {
    const p = readPlace(req, res);
    if (!p) return;
    const now = new Date().toISOString();
    const r = q.insert.run(p.name, p.category, p.address, p.phone, p.website, p.hours, p.notes, p.lon, p.lat, p.visibility, clean(req.body?.added_by, 60) || null, now, now);
    res.json({ ok: true, place: shape(q.byId.get(Number(r.lastInsertRowid))) });
  });

  app.put('/api/places/:id', sameOrigin, needStaff, (req, res) => {
    const id = Number(req.params.id);
    if (!q.byId.get(id)) return fail(res, 404, 'Place not found');
    const p = readPlace(req, res);
    if (!p) return;
    q.update.run(p.name, p.category, p.address, p.phone, p.website, p.hours, p.notes, p.lon, p.lat, p.visibility, new Date().toISOString(), id);
    res.json({ ok: true, place: shape(q.byId.get(id)) });
  });

  app.delete('/api/places/:id', sameOrigin, needStaff, (req, res) => {
    const id = Number(req.params.id);
    if (!q.byId.get(id)) return fail(res, 404, 'Place not found');
    q.del.run(id);
    q.delReviews.run(`C${id}`); // its reviews would point at nothing
    res.json({ ok: true });
  });

  // ---------- pin corrections for OpenStreetMap places ----------
  // OSM sometimes has a place's point in the wrong spot. Staff can drag the pin to the right one;
  // the corrected position then replaces OSM's in search results, place cards and directions.
  // (The name printed on the map itself comes from the map tiles and only moves when OSM is fixed.)
  db.exec(`
    CREATE TABLE IF NOT EXISTS place_fix (
      osm TEXT PRIMARY KEY,           -- N123 / W123 / R123
      lon REAL NOT NULL, lat REAL NOT NULL,
      old_lon REAL, old_lat REAL, name TEXT, updated_at TEXT NOT NULL
    );
  `);
  const fq = {
    all: db.prepare('SELECT osm, lon, lat FROM place_fix'),
    upsert: db.prepare(`INSERT INTO place_fix (osm, lon, lat, old_lon, old_lat, name, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(osm) DO UPDATE SET lon = excluded.lon, lat = excluded.lat, name = excluded.name, updated_at = excluded.updated_at`),
    del: db.prepare('DELETE FROM place_fix WHERE osm = ?'),
    one: db.prepare('SELECT * FROM place_fix WHERE osm = ?'),
  };
  // kept in memory: it is consulted for every search result
  let fixes = new Map(fq.all.all().map((f) => [f.osm, f]));
  const reloadFixes = () => { fixes = new Map(fq.all.all().map((f) => [f.osm, f])); };

  /** Replaces the position of any result that has a correction. Accepts one result or a list. */
  function applyFixes(results) {
    if (!fixes.size || !results) return results;
    const fix = (r) => {
      const f = r && r.osm && fixes.get(r.osm);
      return f ? { ...r, lon: f.lon, lat: f.lat, pin_corrected: true } : r;
    };
    return Array.isArray(results) ? results.map(fix) : fix(results);
  }

  app.put('/api/place-fixes/:osm', sameOrigin, needStaff, (req, res) => {
    const osm = String(req.params.osm);
    const lon = Number(req.body?.lon), lat = Number(req.body?.lat);
    if (!/^[NWR]\d{1,15}$/.test(osm)) return fail(res, 400, 'Only places from the map data can be moved this way');
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return fail(res, 400, 'The location is not valid');
    const before = fq.one.get(osm);
    const oldLon = before ? before.old_lon : Number(req.body?.old_lon);
    const oldLat = before ? before.old_lat : Number(req.body?.old_lat);
    fq.upsert.run(osm, Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6,
      Number.isFinite(oldLon) ? oldLon : null, Number.isFinite(oldLat) ? oldLat : null, clean(req.body?.name, 200) || null, new Date().toISOString());
    reloadFixes();
    res.json({ ok: true, fix: fixes.get(osm) });
  });

  app.delete('/api/place-fixes/:osm', sameOrigin, needStaff, (req, res) => {
    const before = fq.one.get(String(req.params.osm));
    if (!before) return fail(res, 404, 'This place has no pin correction');
    fq.del.run(before.osm);
    reloadFixes();
    res.json({ ok: true, original: before.old_lon != null ? { lon: before.old_lon, lat: before.old_lat } : null });
  });

  return {
    configured, applyFixes,
    stats: () => { const c = q.counts.get(); return { places: c.total, public: c.public || 0, pin_corrections: fixes.size }; },
  };
}
