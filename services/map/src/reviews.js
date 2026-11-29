// Reviews and ratings: people sign in with Google and leave one rating + review per place.
//
//  - Stored in SQLite under USER_DATA_DIR (a Railway volume in production), never in the map data.
//  - Google sign-in: the browser gets an ID token from Google, the server verifies its signature
//    against Google's public keys and then issues its own signed session cookie.
//  - Only the Google account id, display name and picture are kept. No email, no password.
//  - Reviews appear immediately; anyone signed in can report one; an admin (ADMIN_PASSWORD) can
//    hide, restore or delete reviews at /admin.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';

const SESSION_COOKIE = 'wavmap_session';
const SESSION_DAYS = 30;
const MAX_TEXT = 1000;
const MAX_POSTS_PER_DAY = 20;
const PLACE_KEY = /^([NWRC]\d{1,15}|-?\d{1,2}\.\d{5},-?\d{1,3}\.\d{5})$/; // OSM id, C<id> for a WAVHub place, or "lat,lon" for unnamed points
const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

// ---------- Google ID token verification ----------
let certCache = { keys: null, until: 0 };
async function googleKeys() {
  if (certCache.keys && Date.now() < certCache.until) return certCache.keys;
  const res = await fetch(GOOGLE_CERTS, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Could not load Google keys (${res.status})`);
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] || 3600);
  certCache = { keys: (await res.json()).keys, until: Date.now() + Math.min(maxAge, 86400) * 1000 };
  return certCache.keys;
}

/**
 * Verifies a Google ID token (JWT, RS256) and returns its claims.
 * `getKeys` is injectable so the signature check can be tested without calling Google.
 */
export async function verifyGoogleToken(token, clientId, { getKeys = googleKeys, now = Date.now() } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  let header, claims;
  try {
    header = JSON.parse(unb64(parts[0]).toString('utf8'));
    claims = JSON.parse(unb64(parts[1]).toString('utf8'));
  } catch { throw new Error('Malformed token'); }
  if (header.alg !== 'RS256') throw new Error('Unsupported token algorithm');
  const jwk = (await getKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Unknown signing key');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, unb64(parts[2]));
  if (!ok) throw new Error('Bad token signature');
  if (!GOOGLE_ISSUERS.has(claims.iss)) throw new Error('Wrong token issuer');
  if (claims.aud !== clientId) throw new Error('Token is for another application');
  const seconds = now / 1000;
  if (!claims.exp || seconds > claims.exp + 60) throw new Error('Token expired');
  if (claims.iat && seconds < claims.iat - 300) throw new Error('Token not valid yet');
  if (!claims.sub) throw new Error('Token has no user id');
  return claims;
}

// ---------- storage ----------
function openDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'reviews.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS user (
      id TEXT PRIMARY KEY,            -- "g:<google sub>"
      name TEXT NOT NULL, picture TEXT,
      created_at TEXT NOT NULL, banned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS review (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      place TEXT NOT NULL, place_name TEXT, lon REAL, lat REAL,
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'visible',   -- visible | hidden
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (place, user_id)
    );
    CREATE INDEX IF NOT EXISTS review_place ON review(place, status);
    CREATE INDEX IF NOT EXISTS review_user ON review(user_id, created_at);
    CREATE TABLE IF NOT EXISTS report (
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (review_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  return db;
}

/** A restore uploaded through the admin page is swapped in here, before the database is opened. */
function applyPendingRestore(dir) {
  const pending = path.join(dir, 'reviews.db.restore');
  if (!fs.existsSync(pending)) return;
  const live = path.join(dir, 'reviews.db');
  const keep = path.join(dir, 'backups');
  fs.mkdirSync(keep, { recursive: true });
  if (fs.existsSync(live)) {
    // Copy through SQLite, not by renaming the file: recent changes may still sit in the -wal file
    // next to it, and a plain rename would leave them behind.
    const copy = path.join(keep, `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    const old = new DatabaseSync(live);
    try { old.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`); } finally { old.close(); }
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(live + ext, { force: true });
  }
  fs.renameSync(pending, live);
  console.log('Reviews: restored from the uploaded backup; the previous database was kept in backups/pre-restore-*.db');
}

/** Opens a SQLite file read-only and checks that it really is a healthy reviews database. */
function inspectBackup(file) {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    if (d.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('The file is damaged');
    const tables = new Set(d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    if (!tables.has('review') || !tables.has('user')) throw new Error('This is not a WAVMAP reviews backup');
    return { reviews: d.prepare('SELECT COUNT(*) AS c FROM review').get().c, users: d.prepare('SELECT COUNT(*) AS c FROM user').get().c };
  } finally { d.close(); }
}

export function registerReviews(app, config, { devLogin = false } = {}) {
  const clientId = config.googleClientId;
  let db;
  try {
    fs.mkdirSync(config.userDataDir, { recursive: true });
    applyPendingRestore(config.userDataDir);
    db = openDb(config.userDataDir);
  } catch (e) {
    console.error(`Reviews disabled: cannot open ${config.userDataDir} (${e.message})`);
    return { enabled: false };
  }

  // session signing key: from the environment, or generated once and kept next to the reviews
  let secret = config.sessionSecret;
  if (!secret) {
    secret = db.prepare("SELECT v FROM setting WHERE k = 'session_secret'").get()?.v;
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      db.prepare("INSERT INTO setting VALUES ('session_secret', ?)").run(secret);
    }
  }
  const sign = (payload) => {
    const body = b64url(JSON.stringify(payload));
    return `${body}.${b64url(crypto.createHmac('sha256', secret).update(body).digest())}`;
  };
  const unsign = (value) => {
    const [body, mac] = String(value || '').split('.');
    if (!body || !mac) return null;
    const expect = crypto.createHmac('sha256', secret).update(body).digest();
    const got = unb64(mac);
    if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
    try {
      const p = JSON.parse(unb64(body).toString('utf8'));
      return p.exp > Date.now() ? p : null;
    } catch { return null; }
  };

  const q = {
    user: db.prepare('SELECT * FROM user WHERE id = ?'),
    upsertUser: db.prepare(`INSERT INTO user (id, name, picture, created_at) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, picture = excluded.picture`),
    list: db.prepare(`SELECT r.id, r.rating, r.body, r.created_at, r.updated_at, r.user_id, u.name, u.picture
      FROM review r JOIN user u ON u.id = r.user_id
      WHERE r.place = ? AND r.status = 'visible' ORDER BY r.updated_at DESC LIMIT 100`),
    summary: db.prepare("SELECT COUNT(*) AS count, AVG(rating) AS average FROM review WHERE place = ? AND status = 'visible'"),
    upsert: db.prepare(`INSERT INTO review (place, place_name, lon, lat, user_id, rating, body, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(place, user_id) DO UPDATE SET rating = excluded.rating, body = excluded.body,
        place_name = excluded.place_name, updated_at = excluded.updated_at`), // status stays: editing must not undo a moderator's "hide"
    mine: db.prepare('SELECT id FROM review WHERE place = ? AND user_id = ?'),
    byId: db.prepare('SELECT * FROM review WHERE id = ?'),
    del: db.prepare('DELETE FROM review WHERE id = ?'),
    todayCount: db.prepare('SELECT COUNT(*) AS c FROM review WHERE user_id = ? AND created_at > ?'),
    report: db.prepare('INSERT OR IGNORE INTO report VALUES (?,?,?,?)'),
    setStatus: db.prepare('UPDATE review SET status = ? WHERE id = ?'),
    clearReports: db.prepare('DELETE FROM report WHERE review_id = ?'),
    ban: db.prepare('UPDATE user SET banned = ? WHERE id = ?'),
  };

  const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));
  const currentUser = (req) => {
    const s = unsign(cookies(req)[SESSION_COOKIE]);
    const u = s && q.user.get(s.uid);
    return u && !u.banned ? u : null;
  };
  const publicUser = (u) => (u ? { name: u.name, picture: u.picture } : null);
  const setSession = (req, res, uid) => {
    const exp = Date.now() + SESSION_DAYS * 86400e3;
    const secure = req.secure || req.get('x-forwarded-proto') === 'https';
    res.append('set-cookie', `${SESSION_COOKIE}=${sign({ uid, exp })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`);
  };
  // state-changing requests must come from our own pages (the cookie is SameSite=Lax as well)
  const sameOrigin = (req, res, next) => {
    const origin = req.get('origin');
    let host = null;
    try { host = origin ? new URL(origin).host : null; } catch { /* "null" or malformed */ }
    if (origin && host !== req.get('host')) return res.status(403).json({ error: 'Cross-site request refused' });
    next();
  };
  const needUser = (req, res, next) => {
    req.user = currentUser(req);
    if (!req.user) return res.status(401).json({ error: 'Sign in to do this' });
    next();
  };
  const fail = (res, status, error) => res.status(status).json({ error });

  // ---------- sign-in ----------
  app.post('/auth/google', sameOrigin, async (req, res) => {
    if (!clientId) return fail(res, 503, 'Google sign-in is not configured on this server');
    try {
      const c = await verifyGoogleToken(req.body?.credential, clientId);
      const uid = `g:${c.sub}`;
      if (q.user.get(uid)?.banned) return fail(res, 403, 'This account can no longer post reviews');
      q.upsertUser.run(uid, clean(c.name || c.given_name || 'Google user', 80) || 'Google user', /^https:\/\//.test(c.picture || '') ? c.picture.slice(0, 500) : null, new Date().toISOString());
      setSession(req, res, uid);
      res.json({ user: publicUser(q.user.get(uid)) });
    } catch (e) {
      fail(res, 401, `Sign-in failed: ${e.message}`);
    }
  });

  // Local testing only: sign in without Google. Never enabled unless DEV_LOGIN=1 is set by hand.
  if (devLogin) {
    app.post('/auth/dev', (req, res) => {
      const name = clean(req.body?.name, 40) || 'Test User';
      const uid = `dev:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      q.upsertUser.run(uid, name, null, new Date().toISOString());
      setSession(req, res, uid);
      res.json({ user: publicUser(q.user.get(uid)) });
    });
  }

  app.get('/auth/me', (req, res) => {
    res.set('cache-control', 'no-store');
    res.json({ user: publicUser(currentUser(req)) });
  });

  app.post('/auth/logout', sameOrigin, (req, res) => {
    res.append('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });

  // ---------- reviews ----------
  const summaryOf = (place) => {
    const s = q.summary.get(place);
    return { count: s.count, average: s.count ? Math.round(s.average * 10) / 10 : null };
  };

  app.get('/api/reviews', (req, res) => {
    const place = String(req.query.place || '');
    if (!PLACE_KEY.test(place)) return fail(res, 400, 'place is required');
    const me = currentUser(req);
    res.set('cache-control', 'no-store');
    res.json({
      place,
      summary: summaryOf(place),
      reviews: q.list.all(place).map((r) => ({
        id: r.id, rating: r.rating, text: r.body, created_at: r.created_at, edited: r.updated_at !== r.created_at,
        user: { name: r.name, picture: r.picture }, mine: !!me && me.id === r.user_id,
      })),
    });
  });

  // ratings for several places at once (used to show stars in search results)
  app.get('/api/reviews/summary', (req, res) => {
    const places = String(req.query.places || '').split(';').filter((p) => PLACE_KEY.test(p)).slice(0, 40);
    res.set('cache-control', 'no-store');
    res.json(Object.fromEntries(places.map((p) => [p, summaryOf(p)]).filter(([, s]) => s.count)));
  });

  app.post('/api/reviews', sameOrigin, needUser, (req, res) => {
    const b = req.body || {};
    const place = String(b.place || '');
    const rating = Number(b.rating);
    if (!PLACE_KEY.test(place)) return fail(res, 400, 'Unknown place');
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(res, 400, 'Choose 1 to 5 stars');
    const text = clean(b.text, MAX_TEXT);
    const existing = q.mine.get(place, req.user.id);
    if (!existing && q.todayCount.get(req.user.id, new Date(Date.now() - 86400e3).toISOString()).c >= MAX_POSTS_PER_DAY) {
      return fail(res, 429, 'You have posted many reviews today. Please try again tomorrow.');
    }
    const lon = Number(b.lon), lat = Number(b.lat);
    const now = new Date().toISOString();
    q.upsert.run(place, clean(b.name, 200) || null, Number.isFinite(lon) ? lon : null, Number.isFinite(lat) ? lat : null, req.user.id, rating, text, now, now);
    res.json({ ok: true, id: q.mine.get(place, req.user.id).id, summary: summaryOf(place) });
  });

  app.delete('/api/reviews/:id', sameOrigin, needUser, (req, res) => {
    const r = q.byId.get(Number(req.params.id));
    if (!r || r.user_id !== req.user.id) return fail(res, 404, 'Review not found');
    q.del.run(r.id);
    res.json({ ok: true, summary: summaryOf(r.place) });
  });

  app.post('/api/reviews/:id/report', sameOrigin, needUser, (req, res) => {
    const r = q.byId.get(Number(req.params.id));
    if (!r || r.status !== 'visible') return fail(res, 404, 'Review not found');
    if (r.user_id === req.user.id) return fail(res, 400, 'You cannot report your own review');
    q.report.run(r.id, req.user.id, clean(req.body?.reason, 300) || null, new Date().toISOString());
    res.json({ ok: true });
  });

  // ---------- moderation ----------
  const adminOk = (req) => {
    const given = Buffer.from(String(req.get('x-admin-password') || ''));
    const want = Buffer.from(String(config.adminPassword || ''));
    return want.length >= 8 && given.length === want.length && crypto.timingSafeEqual(given, want);
  };
  // slow down password guessing: 10 wrong tries per address, then locked for 15 minutes
  const badTries = new Map();
  const needAdmin = (req, res, next) => {
    if (!config.adminPassword) return fail(res, 503, 'Set ADMIN_PASSWORD (8+ characters) on the server to use the admin page');
    const t = badTries.get(req.ip);
    if (t && t.count >= 10 && Date.now() < t.until) return fail(res, 429, 'Too many wrong passwords. Try again in 15 minutes.');
    if (!adminOk(req)) {
      badTries.set(req.ip, { count: (t && Date.now() < t.until ? t.count : 0) + 1, until: Date.now() + 15 * 60e3 });
      if (badTries.size > 5000) badTries.clear();
      return fail(res, 401, 'Wrong admin password');
    }
    badTries.delete(req.ip);
    res.set('cache-control', 'no-store');
    next();
  };

  app.get('/api/admin/reviews', needAdmin, (req, res) => {
    const only = req.query.filter === 'reported' ? 'HAVING reports > 0' : req.query.filter === 'hidden' ? "HAVING r.status = 'hidden'" : '';
    const rows = db.prepare(`SELECT r.id, r.place, r.place_name, r.lon, r.lat, r.rating, r.body, r.status, r.created_at, r.updated_at,
        u.id AS user_id, u.name AS user_name, u.banned,
        (SELECT COUNT(*) FROM report p WHERE p.review_id = r.id) AS reports,
        (SELECT group_concat(p.reason, ' | ') FROM report p WHERE p.review_id = r.id AND p.reason IS NOT NULL) AS reasons
      FROM review r JOIN user u ON u.id = r.user_id
      GROUP BY r.id ${only} ORDER BY reports DESC, r.updated_at DESC LIMIT 300`).all();
    const totals = db.prepare("SELECT COUNT(*) AS reviews, SUM(status = 'hidden') AS hidden, (SELECT COUNT(*) FROM user) AS users, (SELECT COUNT(DISTINCT review_id) FROM report) AS reported FROM review").get();
    res.json({ totals, reviews: rows });
  });

  app.post('/api/admin/reviews/:id', needAdmin, (req, res) => {
    const r = q.byId.get(Number(req.params.id));
    if (!r) return fail(res, 404, 'Review not found');
    const action = req.body?.action;
    if (action === 'hide') q.setStatus.run('hidden', r.id);
    else if (action === 'show') { q.setStatus.run('visible', r.id); q.clearReports.run(r.id); }
    else if (action === 'delete') q.del.run(r.id);
    else if (action === 'ban') { q.ban.run(1, r.user_id); db.prepare("UPDATE review SET status = 'hidden' WHERE user_id = ?").run(r.user_id); }
    else if (action === 'unban') q.ban.run(0, r.user_id);
    else return fail(res, 400, 'Unknown action');
    res.json({ ok: true });
  });

  // ---------- backups ----------
  // 1. a snapshot on the volume every day (protects against mistakes and bad deploys)
  // 2. GET /api/backup with a token: a fresh copy for the off-site backup job
  // 3. download / restore from the admin page
  const backupDir = path.join(config.userDataDir, 'backups');
  const KEEP_SNAPSHOTS = 14;
  const snapshotTo = (file) => {
    fs.rmSync(file, { force: true });
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`); // a consistent copy, safe while the site is in use
    return file;
  };
  const listSnapshots = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [])
    .filter((f) => /^(reviews|pre-restore)-.+\.db$/.test(f))
    .map((f) => { const s = fs.statSync(path.join(backupDir, f)); return { name: f, bytes: s.size, at: s.mtime.toISOString() }; })
    .sort((a, b) => b.at.localeCompare(a.at));
  function dailySnapshot() {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      const file = path.join(backupDir, `reviews-${new Date().toISOString().slice(0, 10)}.db`);
      if (!fs.existsSync(file)) snapshotTo(file);
      const dated = listSnapshots().filter((s) => s.name.startsWith('reviews-'));
      for (const old of dated.slice(KEEP_SNAPSHOTS)) fs.rmSync(path.join(backupDir, old.name), { force: true });
      // copies made before a restore are kept for 30 days
      for (const s of listSnapshots().filter((x) => x.name.startsWith('pre-restore-') && Date.now() - Date.parse(x.at) > 30 * 86400e3)) fs.rmSync(path.join(backupDir, s.name), { force: true });
    } catch (e) { console.error('Reviews: snapshot failed:', e.message); }
  }
  dailySnapshot();
  setInterval(dailySnapshot, 6 * 3600e3).unref();

  const sendFreshCopy = (res) => {
    const tmp = path.join(config.userDataDir, `export-${crypto.randomBytes(6).toString('hex')}.db`);
    try {
      snapshotTo(tmp);
      // the key that signs sign-in cookies never leaves the server: a restored copy gets a new one
      // (everyone simply signs in again)
      const copy = new DatabaseSync(tmp);
      copy.exec("DELETE FROM setting WHERE k = 'session_secret'; VACUUM;");
      copy.close();
      const info = inspectBackup(tmp);
      res.set({
        'content-type': 'application/vnd.sqlite3', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="wavmap-reviews-${new Date().toISOString().slice(0, 10)}.db"`,
        'x-wavmap-reviews': String(info.reviews), 'x-wavmap-users': String(info.users),
      });
      res.send(fs.readFileSync(tmp));
    } catch (e) {
      fail(res, 500, `Backup failed: ${e.message}`);
    } finally { fs.rmSync(tmp, { force: true }); }
  };

  // off-site job: needs BACKUP_TOKEN (24+ characters) in the x-backup-token header
  app.get('/api/backup', (req, res) => {
    const want = Buffer.from(String(config.backupToken || ''));
    const given = Buffer.from(String(req.get('x-backup-token') || ''));
    if (want.length < 24) return fail(res, 503, 'Set BACKUP_TOKEN (24+ characters) on the server to enable off-site backups');
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return fail(res, 401, 'Wrong backup token');
    sendFreshCopy(res);
  });

  app.get('/api/admin/backup', needAdmin, (req, res) => sendFreshCopy(res));
  app.get('/api/admin/backups', needAdmin, (req, res) => res.json({ keep_days: KEEP_SNAPSHOTS, offsite: String(config.backupToken || '').length >= 24, snapshots: listSnapshots() }));

  // Restore: the uploaded file is checked, then swapped in when the server restarts a moment later.
  app.post('/api/admin/restore', needAdmin, express.raw({ type: 'application/octet-stream', limit: '200mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return fail(res, 400, 'Upload the .db backup file');
    const tmp = path.join(config.userDataDir, 'reviews.db.incoming');
    try {
      fs.writeFileSync(tmp, req.body);
      const info = inspectBackup(tmp);
      fs.renameSync(tmp, path.join(config.userDataDir, 'reviews.db.restore'));
      res.json({ ok: true, ...info, note: 'Backup accepted. The server restarts now and comes back with the restored reviews.' });
      console.log(`Reviews: restore accepted (${info.reviews} reviews, ${info.users} users); restarting`);
      setTimeout(() => process.exit(1), 800).unref(); // the platform restarts the service; the swap happens at start-up
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      fail(res, 400, `Not restored: ${e.message}`);
    }
  });

  const stats = () => db.prepare("SELECT COUNT(*) AS reviews, (SELECT COUNT(*) FROM user) AS users FROM review WHERE status = 'visible'").get();
  // shared with places.js, which keeps WAVHub's own places in the same database
  const ctx = { db, sign, unsign, cookies, sameOrigin, fail };
  return { enabled: true, canPost: !!clientId || devLogin, stats, ctx, close: () => db.close() };
}
