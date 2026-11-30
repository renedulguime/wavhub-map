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
export const PLACE_CATEGORIES = ['Office', 'Branch', 'Client site', 'Project site', 'Store', 'Pharmacy', 'Warehouse', 'Service center', 'Other'];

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
  // "ref" = the place's id in the list it was imported from (e.g. a store number): importing the same
  // list again updates those places instead of adding them twice
  if (!db.prepare('PRAGMA table_info(custom_place)').all().some((c) => c.name === 'ref')) db.exec('ALTER TABLE custom_place ADD COLUMN ref TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS custom_place_ref ON custom_place(ref) WHERE ref IS NOT NULL');
  const q = {
    byRef: db.prepare('SELECT * FROM custom_place WHERE ref = ?'),
    insertRef: db.prepare(`INSERT INTO custom_place (name, category, address, phone, website, hours, notes, lon, lat, visibility, added_by, created_at, updated_at, ref)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    // a repeated import refreshes the details but keeps the pin and the visibility staff may have corrected
    updateRef: db.prepare('UPDATE custom_place SET name = ?, category = ?, address = ?, phone = ?, website = ?, hours = ?, notes = ?, updated_at = ? WHERE ref = ?'),
    all: db.prepare('SELECT * FROM custom_place ORDER BY name COLLATE NOCASE LIMIT 20000'),
    publicOnly: db.prepare("SELECT * FROM custom_place WHERE visibility = 'public' ORDER BY name COLLATE NOCASE LIMIT 20000"),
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
  const shape = (p) => lean({
    id: p.id, key: `C${p.id}`, name: p.name, category: p.category, address: p.address, phone: p.phone,
    website: p.website, hours: p.hours, notes: p.notes, lon: p.lon, lat: p.lat, visibility: p.visibility,
    added_by: p.added_by, updated_at: p.updated_at, ref: p.ref || undefined,
  });
  // empty fields are left out: with a thousand places that is a good part of the download
  function lean(o) { for (const k of Object.keys(o)) if (o[k] === null || o[k] === '') delete o[k]; return o; }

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
  // The public list changes only when staff change a place. Its address carries a version, so
  // browsers and the CDN keep it until then instead of asking the server on every page view.
  let listVersion = null;
  const touched = () => { listVersion = null; };
  const version = () => {
    if (!listVersion) {
      const v = db.prepare("SELECT COUNT(*) AS n, SUM(visibility = 'public') AS p, MAX(updated_at) AS t FROM custom_place").get();
      listVersion = crypto.createHash('sha1').update(`${v.n}|${v.p}|${v.t}`).digest('hex').slice(0, 10);
    }
    return listVersion;
  };
  app.get('/places.json', (req, res) => {
    res.set('cache-control', req.query.v === version() ? 'public, max-age=31536000, immutable' : 'public, max-age=60');
    res.json({ version: version(), places: q.publicOnly.all().map(shape) });
  });
  app.get('/api/places', (req, res) => {
    res.set('cache-control', 'no-store'); // the answer depends on the staff cookie
    const staff = isStaff(req);
    res.json({ staff, categories: PLACE_CATEGORIES, places: (staff ? q.all : q.publicOnly).all().map(shape) });
  });

  /** Validates the form; returns the cleaned fields or sends a 400 and returns null. */
  function readPlace(req, res) {
    const p = checkPlace(req.body || {});
    if (p.error) { fail(res, 400, p.error); return null; }
    return p;
  }
  /** Cleans one place; returns the fields, or { error } saying what is wrong with it. */
  function checkPlace(b) {
    const name = clean(b.name, 120);
    const blank = (v) => v === '' || v === null || v === undefined;
    const lon = blank(b.lon) ? NaN : Number(b.lon), lat = blank(b.lat) ? NaN : Number(b.lat);
    if (!name) return { error: 'Give the place a name' };
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return { error: 'The location is not valid' };
    let website = clean(b.website, 300);
    if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
    if (website && !/^https?:\/\/[^\s"'<>]+$/i.test(website)) return { error: 'The website address is not valid' };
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
    touched();
    res.json({ ok: true, place: shape(q.byId.get(Number(r.lastInsertRowid))) });
  });

  // Many places at once (the staff "Import CSV" button). Rows with a "ref" are matched to an earlier
  // import of the same list. Nothing is deleted; rows that are not valid are reported back.
  app.post('/api/places/import', sameOrigin, needStaff, (req, res) => {
    const rows = req.body?.places;
    if (!Array.isArray(rows) || !rows.length || rows.length > 500) return fail(res, 400, 'Send 1 to 500 places at a time');
    const now = new Date().toISOString();
    const by = clean(req.body?.added_by, 60) || 'import';
    const out = { added: 0, updated: 0, rejected: [] };
    db.exec('BEGIN');
    try {
      rows.forEach((row, i) => {
        const p = checkPlace(row && typeof row === 'object' ? row : {});
        if (p.error) { if (out.rejected.length < 50) out.rejected.push({ row: i, name: clean(row?.name, 80), reason: p.error }); return; }
        if (p.lon < 114 || p.lon > 129 || p.lat < 3 || p.lat > 22) { if (out.rejected.length < 50) out.rejected.push({ row: i, name: p.name, reason: 'The location is outside the Philippines (are lat and lon swapped?)' }); return; }
        const ref = clean(row.ref, 80) || null;
        if (ref && q.byRef.get(ref)) {
          q.updateRef.run(p.name, p.category, p.address, p.phone, p.website, p.hours, p.notes, now, ref);
          out.updated++;
        } else {
          q.insertRef.run(p.name, p.category, p.address, p.phone, p.website, p.hours, p.notes, p.lon, p.lat, p.visibility, by, now, now, ref);
          out.added++;
        }
      });
      db.exec('COMMIT');
      touched();
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ ok: true, ...out });
  });

  app.put('/api/places/:id', sameOrigin, needStaff, (req, res) => {
    const id = Number(req.params.id);
    if (!q.byId.get(id)) return fail(res, 404, 'Place not found');
    const p = readPlace(req, res);
    if (!p) return;
    q.update.run(p.name, p.category, p.address, p.phone, p.website, p.hours, p.notes, p.lon, p.lat, p.visibility, new Date().toISOString(), id);
    touched();
    res.json({ ok: true, place: shape(q.byId.get(id)) });
  });

  app.delete('/api/places/:id', sameOrigin, needStaff, (req, res) => {
    const id = Number(req.params.id);
    if (!q.byId.get(id)) return fail(res, 404, 'Place not found');
    q.del.run(id);
    touched();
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
    configured, applyFixes, version, categories: PLACE_CATEGORIES,
    stats: () => { const c = q.counts.get(); return { places: c.total, public: c.public || 0, pin_corrections: fixes.size }; },
  };
}
