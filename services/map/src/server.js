// WAVHub Map server: vector tiles, styles, fonts, geocoding API, routing API and the web map.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import compression from 'compression';
import { config } from './config.js';
import { TileStore } from './tiles.js';
import { SearchIndex } from './search.js';
import { Transit } from './transit.js';
import { Areas } from './areas.js';
import { registerReviews } from './reviews.js';
import { registerPlaces } from './places.js';
import { Router, MODES } from './routing.js';
import { buildStyle, THEME_NAMES } from './style.js';
import { QUICK_CATEGORIES } from './categories.js';
import { ensureData } from './fetch-data.js';

const tiles = new TileStore(path.join(config.dataDir, 'ph.pmtiles'));
const search = new SearchIndex(path.join(config.dataDir, 'search.db'));
const transit = new Transit(path.join(config.dataDir, 'transit.db'));
const areas = new Areas(path.join(config.dataDir, 'admin.db'));
const router = new Router(config.valhallaUrl);
const fontsDir = path.join(config.dataDir, 'fonts');
const startedAt = new Date().toISOString();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// ---------- helpers ----------
const baseUrl = (req) => process.env.PUBLIC_URL?.replace(/\/$/, '') || `${req.protocol}://${req.get('host')}`;

const num = (v, min, max) => {
  if (v === '' || v === null || v === undefined || typeof v === 'object') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const lonLat = (lon, lat) => {
  const x = num(lon, -180, 180);
  const y = num(lat, -90, 90);
  return x === null || y === null ? null : [x, y];
};
/** "lon,lat;lon,lat" or [[lon,lat],...] -> [[lon,lat],...] */
const parsePoints = (v) => {
  const arr = Array.isArray(v) ? v : String(v || '').split(';').map((p) => p.split(','));
  const pts = arr.map((p) => (Array.isArray(p) ? lonLat(p[0], p[1]) : null));
  return pts.length && pts.every(Boolean) ? pts : null;
};
const bad = (res, msg) => res.status(400).json({ error: msg });
/** z/x/y from the URL, or null when they are not a real tile address */
const tileAddress = (req) => {
  const z = Number(req.params.z), x = Number(req.params.x), y = Number(req.params.y);
  return [z, x, y].every(Number.isInteger) && z >= 0 && z <= 24 && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z ? [z, x, y] : null;
};
/** Data still loading (right after a deploy): say so without letting the CDN keep the answer. */
const notReady = (res, what) => res.status(503).set({ 'cache-control': 'no-store', 'retry-after': '5' }).json({ error: `${what} not loaded yet` });
const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- middleware ----------
// Tiles are stored gzipped already. Fonts are protobuf, which the default filter skips, yet they shrink ~45%.
app.use(compression({
  filter: (req, res) => !req.path.startsWith('/tiles/') && !req.path.startsWith('/transit/') && !req.path.startsWith('/boundaries/')
    && (req.path.startsWith('/fonts/') || compression.filter(req, res)),
}));
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.set({
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'geolocation=(self), microphone=(self), camera=(), payment=()',
  });
  if (req.secure) res.set('strict-transport-security', 'max-age=31536000');
  next();
});

// Answers from the API and the sign-in endpoints can depend on who is asking (staff-only places, your
// own review, sessions). Default them to "never store"; public, cacheable routes set their own header.
app.use(['/api', '/auth', '/config.json'], (req, res, next) => {
  res.set('cache-control', 'no-store');
  next();
});

// Public map assets (tiles, styles, fonts) are open to every origin.
app.use(['/tiles', '/tiles.json', '/transit', '/transit.json', '/boundaries', '/boundaries.json', '/styles', '/fonts', '/sprite', '/data'], (req, res, next) => {
  res.set('access-control-allow-origin', '*');
  next();
});

// Simple per-IP rate limit for the API
const hits = new Map();
setInterval(() => hits.clear(), 60_000).unref();
function rateLimit(req, res, next) {
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > config.rateLimitPerMinute) return res.status(429).json({ error: 'Too many requests, slow down' });
  next();
}

// API keys: when MAP_API_KEYS is set, outside callers need ?key= or an x-api-key header.
// The built-in web map (same origin) and TRUSTED_ORIGINS don't need a key.
function apiAuth(req, res, next) {
  const origin = req.get('origin');
  if (!config.apiKeys.size) res.set('access-control-allow-origin', '*'); // open API: the same answer for every site
  else {
    res.vary('Origin');
    if (origin && config.trustedOrigins.includes(origin)) res.set('access-control-allow-origin', origin);
  }
  res.set('access-control-allow-headers', 'content-type, x-api-key');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (!config.apiKeys.size) return next();
  const key = req.get('x-api-key') || req.query.key;
  if (key && config.apiKeys.has(key)) return next();
  // the built-in web map and trusted sites: the page's origin must match exactly (not just start the same)
  const from = originOf(origin || req.get('referer') || '');
  if (from && (from === originOf(baseUrl(req)) || config.trustedOrigins.some((o) => originOf(o) === from))) return next();
  return res.status(401).json({ error: 'API key required (?key= or x-api-key header)' });
}
app.use('/api', rateLimit, apiAuth);
app.use('/auth', rateLimit);

// ---------- reviews and ratings (sign-in, posting, moderation) ----------
const reviews = registerReviews(app, config, { devLogin: config.devLogin });
// WAVHub's own places (added by staff) live in the same database
const places = reviews.enabled ? registerPlaces(app, config, reviews.ctx) : null;
// positions corrected by staff ("Move pin") override the map data's in all place results
const fixed = (results) => (places ? places.applyFixes(results) : results);

// ---------- tiles ----------
app.get('/tiles.json', (req, res) => {
  if (!tiles.ready) return res.status(503).json({ error: 'Tiles not loaded yet' });
  res.set('cache-control', 'public, max-age=3600');
  res.json(tiles.tilejson(baseUrl(req)));
});

app.get('/tiles/:z/:x/:y.pbf', wrap(async (req, res) => {
  const t = tileAddress(req);
  if (!t) return res.sendStatus(400);
  if (!tiles.ready) return notReady(res, 'Tiles');
  const tile = await tiles.get(...t);
  res.set('cache-control', 'public, max-age=86400, stale-while-revalidate=604800');
  if (!tile) return res.sendStatus(204);
  res.set('content-type', 'application/x-protobuf');
  res.set('vary', 'accept-encoding');
  if (!tile.gzip) return res.send(tile.data);
  // tiles are stored gzipped: send them as-is; only unzip for the rare client that cannot take gzip
  if (/\bgzip\b/.test(req.get('accept-encoding') || '')) {
    res.set('content-encoding', 'gzip');
    return res.send(tile.data);
  }
  res.send(zlib.gunzipSync(tile.data));
}));

// Raw PMTiles archive (supports HTTP range requests) for offline/mobile clients
app.use('/data', (req, res, next) => (req.path === '/ph.pmtiles' ? next() : res.sendStatus(404)), express.static(config.dataDir, { index: false, dotfiles: 'deny', extensions: false, setHeaders: (res) => res.set('cache-control', 'public, max-age=3600') }));

// ---------- styles & fonts ----------
app.get('/styles', (req, res) => res.json(THEME_NAMES.map((t) => ({ id: t, url: `${baseUrl(req)}/styles/${t}.json` }))));
app.get('/styles/:theme.json', (req, res) => {
  const theme = THEME_NAMES.includes(req.params.theme) ? req.params.theme : null;
  if (!theme) return res.status(404).json({ error: `Unknown style. Use one of: ${THEME_NAMES.join(', ')}` });
  const lang = /^[a-z]{2,3}$|^local$/.test(req.query.lang || '') ? req.query.lang : 'en';
  res.set('cache-control', 'public, max-age=300'); // short: style updates should reach users quickly
  res.json(buildStyle({ theme, lang, baseUrl: baseUrl(req), brand: config.brand, buildings3d: req.query['3d'] === '1', satellite: config.satellite }));
});

app.get('/fonts/:stack/:range.pbf', (req, res) => {
  if (!/^\d+-\d+$/.test(req.params.range)) return res.sendStatus(400);
  const fonts = req.params.stack.split(',').map((f) => f.trim()).concat('Noto Sans Regular');
  for (const font of fonts) {
    if (font.includes('..') || font.includes('/')) continue;
    const file = path.join(fontsDir, font, `${req.params.range}.pbf`);
    if (fs.existsSync(file)) {
      res.set({ 'content-type': 'application/x-protobuf', 'cache-control': 'public, max-age=604800, stale-while-revalidate=604800' });
      return res.sendFile(file);
    }
  }
  res.sendStatus(404);
});

// ---------- API: status ----------
let routingStatus = { at: 0, value: null };
async function routingState() {
  if (Date.now() - routingStatus.at > 30_000) routingStatus = { at: Date.now(), value: router.status() };
  return routingStatus.value;
}
app.get('/api/status', wrap(async (req, res) => {
  res.json({
    name: config.brand,
    started_at: startedAt,
    tiles: tiles.ready ? { ready: true, minzoom: tiles.header.minZoom, maxzoom: tiles.header.maxZoom, built: tiles.metadata?.['planetiler:osm:osmosisreplicationtime'] || null } : { ready: false },
    transit: transit.info,
    areas: areas.info,
    reviews: reviews.enabled ? { enabled: true, ...reviews.stats() } : { enabled: false },
    places: places ? { enabled: true, staff_passcode_set: places.configured, ...places.stats() } : { enabled: false },
    search: search.ready ? { ready: true, places: Number(search.meta.places), osm_data: search.meta.osm_timestamp, built: search.meta.built_at } : { ready: false },
    routing: await routingState(),
    modes: Object.keys(MODES),
  });
}));

// ---------- API: geocoding ----------
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return bad(res, 'q must be at least 2 characters');
  if (!search.ready) return res.status(503).json({ error: 'Search index not loaded yet' });
  const focus = lonLat(req.query.lon, req.query.lat);
  const limit = num(req.query.limit, 1, 50) || 10;
  res.json({ query: q, results: fixed(search.search(q.slice(0, 200), { limit, focus })) });
});

app.get('/api/reverse', (req, res) => {
  const p = lonLat(req.query.lon, req.query.lat);
  if (!p) return bad(res, 'lon and lat required');
  if (!search.ready) return res.status(503).json({ error: 'Search index not loaded yet' });
  const r = fixed(search.reverse(p[0], p[1]));
  r ? res.json(r) : res.status(404).json({ error: 'Nothing found near this point' });
});

app.get('/api/categories', (req, res) => res.json(Object.entries(QUICK_CATEGORIES).map(([id, c]) => ({ id, label: c.label }))));

app.get('/api/nearby', (req, res) => {
  const p = lonLat(req.query.lon, req.query.lat);
  if (!p) return bad(res, 'lon and lat required');
  const category = String(req.query.category || '');
  if (!/^[a-z_]{2,40}$/.test(category)) return bad(res, 'category required (see /api/categories)');
  if (!search.ready) return res.status(503).json({ error: 'Search index not loaded yet' });
  const radius = num(req.query.radius, 100, 50000) || 3000;
  res.json({ category, radius_m: radius, results: fixed(search.nearby(p[0], p[1], category, { radius, limit: num(req.query.limit, 1, 100) || 25 })) });
});

// ---------- public transport routes ----------
app.get('/transit.json', (req, res) => {
  if (!transit.ready) return res.status(503).json({ error: 'Transit routes not loaded' });
  res.set('cache-control', 'public, max-age=3600');
  res.json(transit.tilejson(baseUrl(req)));
});

app.get('/transit/:z/:x/:y.pbf', (req, res) => {
  const t = tileAddress(req);
  if (!t) return res.sendStatus(400);
  if (!transit.ready) return notReady(res, 'Transit routes');
  const data = transit.tile(...t);
  res.set({ 'cache-control': 'public, max-age=86400, stale-while-revalidate=604800', vary: 'accept-encoding' });
  if (!data) return res.sendStatus(204);
  res.set('content-type', 'application/x-protobuf');
  if (/\bgzip\b/.test(req.get('accept-encoding') || '')) {
    res.set('content-encoding', 'gzip');
    return res.send(Buffer.from(data));
  }
  res.send(zlib.gunzipSync(Buffer.from(data)));
});

app.get('/api/transit/near', (req, res) => {
  const p = lonLat(req.query.lon, req.query.lat);
  if (!p) return bad(res, 'lon and lat required');
  if (!transit.ready) return res.status(503).json({ error: 'Transit routes not loaded' });
  const radius = num(req.query.radius, 5, 500) || 40;
  res.json({ radius_m: radius, routes: transit.near(p[0], p[1], { radius, limit: num(req.query.limit, 1, 200) || 80 }) });
});

app.get('/api/transit/route/:id', (req, res) => {
  const r = transit.ready && /^\d+$/.test(req.params.id) && transit.route(Number(req.params.id));
  r ? res.json(r) : res.status(404).json({ error: 'Route not found' });
});

app.get('/api/transit/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return bad(res, 'q must be at least 2 characters');
  if (!transit.ready) return res.status(503).json({ error: 'Transit routes not loaded' });
  res.json({ query: q, routes: transit.search(q.slice(0, 80), num(req.query.limit, 1, 50) || 20) });
});

// ---------- live traffic (TomTom) ----------
// The browser asks this server; the server asks TomTom with the key. So the key is not in the page,
// and nobody can spend the daily allowance except through here (which is rate-limited per address).
if (config.tomtomKey) {
  const trafficHits = new Map();
  setInterval(() => trafficHits.clear(), 60_000).unref();
  const trafficLimit = (req, res, next) => {
    const n = (trafficHits.get(req.ip) || 0) + 1;
    trafficHits.set(req.ip, n);
    return n > 900 ? res.status(429).set('cache-control', 'no-store').end() : next();
  };
  const tomtom = (pathAndQuery) => fetch(`https://api.tomtom.com${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}key=${encodeURIComponent(config.tomtomKey)}`, { signal: AbortSignal.timeout(8000) });
  // the provider said no (bad key, allowance used up) or did not answer: never an error page with details
  const trafficDown = (res, status) => res.status([401, 403, 429].includes(status) ? 503 : 502).set('cache-control', 'no-store').json({ error: 'Traffic data is not available right now' });

  app.get('/traffic/:z/:x/:y.png', trafficLimit, wrap(async (req, res) => {
    const t = tileAddress(req);
    if (!t || t[0] > 22) return res.sendStatus(400);
    let r;
    try { r = await tomtom(`/traffic/map/4/tile/flow/relative0/${t[0]}/${t[1]}/${t[2]}.png?tileSize=512`); } catch { return trafficDown(res, 0); }
    if (!r.ok) return trafficDown(res, r.status);
    // kept by the visitor's own browser for two minutes; not stored by the CDN (traffic goes stale fast)
    res.set({ 'content-type': 'image/png', 'cache-control': 'private, max-age=120' });
    res.send(Buffer.from(await r.arrayBuffer()));
  }));

  const TOMTOM_MODES = { car: 'car', motorcycle: 'motorcycle', truck: 'truck', bus: 'bus' };
  app.get('/api/traffic/eta', wrap(async (req, res) => {
    const points = parsePoints(req.query.points);
    const mode = TOMTOM_MODES[req.query.mode] || null;
    if (!points || points.length < 2 || points.length > 10) return bad(res, 'points: 2-10 points as "lon,lat;lon,lat"');
    if (!mode) return bad(res, `mode: one of ${Object.keys(TOMTOM_MODES).join(', ')}`);
    let r;
    try { r = await tomtom(`/routing/1/calculateRoute/${points.map(([lon, lat]) => `${lat},${lon}`).join(':')}/json?traffic=true&travelMode=${mode}&routeType=fastest`); } catch { return trafficDown(res, 0); }
    if (!r.ok) return trafficDown(res, r.status);
    const s = (await r.json().catch(() => ({}))).routes?.[0]?.summary;
    if (!s || !Number.isFinite(s.travelTimeInSeconds)) return trafficDown(res, 0);
    const delay = Math.max(0, Math.round(s.trafficDelayInSeconds || 0));
    res.set('cache-control', 'private, max-age=60');
    res.json({ provider: 'TomTom', mode: req.query.mode, duration_s: Math.round(s.travelTimeInSeconds), delay_s: delay, distance_km: +(s.lengthInMeters / 1000).toFixed(2) });
  }));
}

// ---------- official areas (PSGC) and their boundaries ----------
// public reference data, the same for everyone - unless API keys are on, then answers stay private
const PSGC_CACHE = config.apiKeys.size ? 'no-store' : 'public, max-age=3600, stale-while-revalidate=86400';
const LEVELS = new Set(['region', 'province', 'district', 'city', 'municipality', 'submunicipality', 'barangay']);
app.get('/boundaries.json', (req, res) => {
  if (!areas.ready) return res.status(503).json({ error: 'Administrative areas not loaded' });
  res.set('cache-control', 'public, max-age=3600');
  res.json(areas.tilejson(baseUrl(req)));
});

app.get('/boundaries/:z/:x/:y.pbf', (req, res) => {
  const t = tileAddress(req);
  if (!t) return res.sendStatus(400);
  if (!areas.ready) return notReady(res, 'Administrative areas');
  const data = areas.tile(...t);
  res.set({ 'cache-control': 'public, max-age=86400, stale-while-revalidate=604800', vary: 'accept-encoding' });
  if (!data) return res.sendStatus(204);
  res.set('content-type', 'application/x-protobuf');
  if (/\bgzip\b/.test(req.get('accept-encoding') || '')) {
    res.set('content-encoding', 'gzip');
    return res.send(Buffer.from(data));
  }
  res.send(zlib.gunzipSync(Buffer.from(data)));
});

app.get('/api/psgc/locate', (req, res) => {
  const p = lonLat(req.query.lon, req.query.lat);
  if (!p) return bad(res, 'lon and lat required');
  if (!areas.ready) return res.status(503).json({ error: 'Administrative areas not loaded' });
  res.set('cache-control', PSGC_CACHE);
  res.json({ lon: p[0], lat: p[1], area: areas.locate(p[0], p[1]) });
});

app.get('/api/psgc/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return bad(res, 'q must be at least 2 characters');
  if (!areas.ready) return res.status(503).json({ error: 'Administrative areas not loaded' });
  const level = LEVELS.has(String(req.query.level)) ? String(req.query.level) : undefined;
  res.set('cache-control', PSGC_CACHE);
  res.json({ query: q, areas: areas.search(q.slice(0, 80), { limit: num(req.query.limit, 1, 50) || 20, level }) });
});

app.get('/api/psgc/:code', (req, res) => {
  const a = areas.ready && /^\d{10}$/.test(req.params.code) && areas.get(req.params.code);
  if (!a) return res.status(404).json({ error: 'No area with this PSGC code (10 digits)' });
  res.set('cache-control', PSGC_CACHE);
  res.json(req.query.children === '1' ? { ...a, children: areas.children(a.code) } : a);
});

app.get('/api/place/:id', (req, res) => {
  const r = search.ready && fixed(search.get(Number(req.params.id)));
  r ? res.json(r) : res.sendStatus(404);
});

// ---------- API: routing ----------
const routeHandler = wrap(async (req, res) => {
  const src = (req.method === 'POST' ? req.body : req.query) || {};
  const points = parsePoints(src.points);
  if (!points || points.length < 2 || points.length > 25) return bad(res, 'points: 2-25 points as "lon,lat;lon,lat"');
  const mode = MODES[src.mode] ? src.mode : 'car';
  const bool = (v) => v === true || v === '1' || v === 'true';
  res.json(await router.route(points, {
    mode,
    alternates: num(src.alternates, 0, 3) ?? 2,
    language: /^[a-z]{2}(-[A-Z]{2})?$/.test(src.language || '') ? src.language : 'en-US',
    avoidTolls: bool(src.avoid_tolls), avoidFerries: bool(src.avoid_ferries), avoidHighways: bool(src.avoid_highways),
  }));
});
app.get('/api/route', routeHandler);
app.post('/api/route', routeHandler);

app.get('/api/isochrone', wrap(async (req, res) => {
  const p = lonLat(req.query.lon, req.query.lat);
  if (!p) return bad(res, 'lon and lat required');
  const minutes = String(req.query.minutes || '10,20,30').split(',').map((m) => num(m, 1, 120)).filter(Boolean);
  if (!minutes.length) return bad(res, 'minutes: 1-120, comma separated');
  res.json(await router.isochrone(p, { mode: MODES[req.query.mode] ? req.query.mode : 'car', minutes }));
}));

app.post('/api/matrix', wrap(async (req, res) => {
  const sources = parsePoints(req.body?.sources);
  const targets = parsePoints(req.body?.targets);
  if (!sources || !targets || sources.length * targets.length > 2500) return bad(res, 'sources and targets: [[lon,lat],...], max 2500 pairs');
  res.json(await router.matrix(sources, targets, { mode: MODES[req.body?.mode] ? req.body.mode : 'car' }));
}));

app.post('/api/optimize', wrap(async (req, res) => {
  const points = parsePoints(req.body?.points);
  if (!points || points.length < 3 || points.length > 50) return bad(res, 'points: 3-50 stops as [[lon,lat],...]');
  res.json(await router.optimize(points, { mode: MODES[req.body?.mode] ? req.body.mode : 'car' }));
}));

app.post('/api/snap', wrap(async (req, res) => {
  const points = parsePoints(req.body?.points);
  if (!points || points.length < 2 || points.length > 5000) return bad(res, 'points: 2-5000 GPS points as [[lon,lat],...]');
  res.json(await router.snap(points, { mode: MODES[req.body?.mode] ? req.body.mode : 'car' }));
}));

// ---------- web app ----------
app.get('/healthz', (req, res) => res.json({ ok: true, tiles: tiles.ready, search: search.ready }));
const clientConfig = () => ({
  brand: config.brand, center: config.defaultCenter, zoom: config.defaultZoom, bounds: config.bounds,
  routing: router.enabled, places: places ? { staffConfigured: places.configured, version: places.version(), categories: places.categories } : null,
  reviews: reviews.enabled ? { googleClientId: config.googleClientId || null, devLogin: config.devLogin } : null,
  traffic: config.traffic, terrain: config.terrain, transit: transit.ready ? transit.info : null, areas: areas.ready ? areas.info : null, mapillary: config.mapillaryToken || null, categories: Object.entries(QUICK_CATEGORIES).map(([id, c]) => ({ id, label: c.label })), modes: Object.keys(MODES),
});
app.get('/config.json', (req, res) => res.json(clientConfig()));

// The map page with the config written into it, plus a tiny script that starts downloading the map
// style while the (much larger) map library is still loading.
const EARLY = "(function(){try{var s=localStorage,q=new URLSearchParams(location.search),t=q.get('style')||s.getItem('wavhub:theme')||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');fetch('/styles/'+t+'.json?lang='+(s.getItem('wavhub:lang')||'en')+(s.getItem('wavhub:3d')==='1'?'&3d=1':''));fetch(location.origin+'/tiles.json');" + (config.satellite ? `if(t==='satellite'){var l=document.createElement('link');l.rel='preconnect';l.crossOrigin='';l.href=${JSON.stringify(new URL(config.satellite.url.replace(/[{}]/g, '')).origin)};document.head.appendChild(l)}` : '') + "}catch(e){}})();";
const SHELL_FILES = ['index.html', 'app.js', 'app.css'].map((f) => path.join(config.publicDir, f));
// The readable source stays in the repository; browsers get it minified (about a quarter fewer bytes
// to download and a third less to parse). Without the minifier the files are served as they are.
const minifier = await import('esbuild').then((m) => m.transformSync).catch(() => null);
const mapLibVersion = JSON.parse(fs.readFileSync(fileURLToPath(import.meta.resolve('maplibre-gl/package.json')), 'utf8')).version;
function minified(buf, loader) {
  if (!minifier) return buf;
  try { return Buffer.from(minifier(buf.toString('utf8'), { loader, minify: true, target: 'es2022', legalComments: 'none', ...(loader === 'js' ? { format: 'esm' } : {}) }).code); }
  catch (e) { console.error(`Could not minify the ${loader} file, serving it as written:`, e.message); return buf; }
}
let shell = { stamp: '', parts: null, assets: {} };
function pageShell() {
  const stamp = SHELL_FILES.map((f) => fs.statSync(f).mtimeMs).join('/');
  if (stamp !== shell.stamp) {
    const [html, jsSrc, cssSrc] = SHELL_FILES.map((f) => fs.readFileSync(f));
    const js = minified(jsSrc, 'js'), css = minified(cssSrc, 'css');
    const v = (buf) => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
    const page = html.toString('utf8').replaceAll('"/app.js"', `"/app.js?v=${v(js)}"`).replaceAll('"/app.css"', `"/app.css?v=${v(css)}"`)
      // the map's worker script (half a megabyte) starts downloading with the page instead of after the map library has run
      .replace('<link rel="modulepreload" href="/app.js', `<link rel="modulepreload" href="/vendor/maplibre/maplibre-gl-worker.mjs?v=${mapLibVersion}" />\n  <link rel="modulepreload" href="/app.js`);
    const at = page.indexOf('<script src="/app.js');
    shell = { stamp, parts: [page.slice(0, at), page.slice(at)], assets: {
      '/app.js': { body: js, type: 'text/javascript; charset=utf-8', v: v(js) },
      '/app.css': { body: css, type: 'text/css; charset=utf-8', v: v(css) },
    } };
  }
  return shell.parts;
}
app.get(['/app.js', '/app.css'], (req, res) => {
  pageShell();
  const asset = shell.assets[req.path];
  // asked for by its version: it never changes at that address; otherwise always revalidated
  res.set({ 'content-type': asset.type, 'cache-control': req.query.v === asset.v ? 'public, max-age=31536000, immutable' : 'no-cache' });
  res.send(asset.body);
});
app.get('/', (req, res) => {
  const [head, tail] = pageShell();
  const cfg = JSON.stringify(clientConfig()).replace(/</g, '\\u003c');
  res.set({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
  res.send(`${head}<script>window.__WAVMAP_CONFIG__=${cfg};${EARLY}</script>\n  ${tail}`);
});
app.use('/vendor/mapillary', express.static(path.join(path.dirname(fileURLToPath(import.meta.resolve('mapillary-js/package.json'))), 'dist'), { maxAge: '7d' }));
app.use('/vendor/maplibre', express.static(path.join(path.dirname(fileURLToPath(import.meta.resolve('maplibre-gl/package.json'))), 'dist'), { maxAge: '7d' }));
app.use(express.static(config.publicDir, {
  extensions: ['html'],
  // code and pages are always revalidated; the icon sheet and app icon change rarely
  // ...and a file asked for with its version (?v=) never changes at that address
  setHeaders: (res, file) => res.set('cache-control', /^[0-9a-f]{10}$/.test(res.req.query.v || '') ? 'public, max-age=31536000, immutable'
    : /[\\/]sprite[\\/]|icon\.svg$/.test(file) ? 'public, max-age=86400, stale-while-revalidate=604800' : 'no-cache'),
}));

app.use((err, req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Server error' : err.message || 'Request failed' });
});

// ---------- start ----------
async function loadData() {
  const t = await tiles.open().catch((e) => (console.error('Tiles:', e.message), false));
  const s = (() => { try { return search.open(); } catch (e) { console.error('Search:', e.message); return false; } })();
  const tr = (() => { try { return transit.open(); } catch (e) { console.error('Transit:', e.message); return false; } })();
  const ar = (() => { try { return areas.open(); } catch (e) { console.error('Areas:', e.message); return false; } })();
  console.log(`Data in ${config.dataDir}: tiles ${t ? 'ready' : 'MISSING'}, search ${s ? `ready (${search.meta.places} places)` : 'MISSING'}, transit ${tr ? `ready (${transit.meta.routes} routes)` : 'not present'}, PSGC areas ${ar ? 'ready' : 'not present'}`);
}

app.listen(config.port, () => console.log(`${config.brand} listening on :${config.port}${router.enabled ? ` · routing ${config.valhallaUrl}` : ' · routing off'}`));
await ensureData(config).catch((e) => console.error('Data download failed:', e.message));
await loadData();

async function warmUp() {
  for (const name of ['ph.pmtiles', 'transit.db', 'search.db', 'admin.db']) {
    const file = path.join(config.dataDir, name);
    if (!fs.existsSync(file)) continue;
    const started = Date.now();
    let bytes = 0;
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 << 20 })) {
      bytes += chunk.length;
      await new Promise((r) => setImmediate(r)); // let waiting requests run between chunks
    }
    console.log(`Warmed ${name}: ${(bytes / 1e6).toFixed(0)} MB in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
}
warmUp().catch((e) => console.error('Warm-up failed:', e.message));
process.on('SIGHUP', loadData); // reload after replacing data files
