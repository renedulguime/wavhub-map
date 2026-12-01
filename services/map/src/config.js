import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

const ESRI_ATTRIBUTION = 'Powered by <a href="https://www.esri.com/">Esri</a> | Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community';

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

export const config = {
  port: Number(env.PORT || 8080),
  // Folder holding ph.pmtiles, search.db, fonts/ and meta.json
  dataDir: path.resolve(env.DATA_DIR || path.join(here, '..', '..', '..', 'data', 'dist')),
  publicDir: path.join(here, '..', 'public'),
  // Where fetch-data.js downloads the weekly data build from (GitHub release assets)
  dataBaseUrl: env.DATA_BASE_URL || '',
  // Valhalla routing service, e.g. http://routing.railway.internal:8002 (optional)
  valhallaUrl: (env.VALHALLA_URL || '').replace(/\/$/, ''),
  // Comma-separated API keys. Empty = API open (tiles/styles are always public).
  apiKeys: new Set(list(env.MAP_API_KEYS)),
  // Origins allowed to call the API without a key (your own web apps)
  trustedOrigins: list(env.TRUSTED_ORIGINS),
  rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE || 300),
  brand: env.MAP_BRAND || 'WAVHub Map',
  // Imagery under the Satellite style. Default: Esri World Imagery. Set all three to switch provider.
  satellite: env.SATELLITE_TILE_URL
    ? { url: env.SATELLITE_TILE_URL, maxzoom: Number(env.SATELLITE_MAXZOOM || 18), attribution: env.SATELLITE_ATTRIBUTION || (/arcgis/i.test(env.SATELLITE_TILE_URL) ? ESRI_ATTRIBUTION : 'Imagery provider') }
    : undefined,
  // Live traffic overlay (transparent raster tiles from a traffic provider). Empty = no Traffic toggle.
  // TomTom key (kept on the server): turns on the Traffic layer and "time with traffic" for routes.
  tomtomKey: (env.TOMTOM_KEY || '').trim(),
  traffic: !env.TRAFFIC_TILE_URL && (env.TOMTOM_KEY || '').trim()
    ? { url: '/traffic/{z}/{x}/{y}.png', maxzoom: 18, tileSize: 512, attribution: '© TomTom', refreshSeconds: Number(env.TRAFFIC_REFRESH_SECONDS || 120), eta: true }
    : env.TRAFFIC_TILE_URL
    ? {
        url: env.TRAFFIC_TILE_URL,
        maxzoom: Number(env.TRAFFIC_MAXZOOM || 18),
        tileSize: Number(env.TRAFFIC_TILE_SIZE || 256),
        attribution: env.TRAFFIC_ATTRIBUTION || (/tomtom/i.test(env.TRAFFIC_TILE_URL) ? '© TomTom' : /here/i.test(env.TRAFFIC_TILE_URL) ? '© HERE' : 'Traffic data provider'),
        refreshSeconds: Number(env.TRAFFIC_REFRESH_SECONDS || 120),
      }
    : null,
  // Elevation tiles for the Terrain layer (hillshade + 3D). Default: Terrain Tiles on the AWS Open Data
  // registry (Terrarium PNG encoding). TERRAIN_TILE_URL=off removes the Terrain toggle.
  terrain: /^off$/i.test(env.TERRAIN_TILE_URL || '')
    ? null
    : {
        url: env.TERRAIN_TILE_URL || 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
        encoding: env.TERRAIN_ENCODING || 'terrarium',
        maxzoom: Number(env.TERRAIN_MAXZOOM || 13),
        attribution: env.TERRAIN_ATTRIBUTION || 'Terrain: Mapzen, SRTM courtesy of USGS',
      },
  // Street View: Mapillary client access token (public by design, starts with "MLY|"). Empty = no Street View.
  mapillaryToken: env.MAPILLARY_TOKEN || '',
  // Reviews and ratings. They live outside the map data, in USER_DATA_DIR (a Railway volume in production).
  userDataDir: path.resolve(env.USER_DATA_DIR || path.join(here, '..', '..', '..', 'data', 'user')),
  googleClientId: env.GOOGLE_CLIENT_ID || '', // Google sign-in for writing reviews; empty = read-only reviews
  sessionSecret: env.SESSION_SECRET || '', // optional: otherwise generated once and stored with the reviews
  adminPassword: env.ADMIN_PASSWORD || '', // 8+ characters; enables the /admin moderation page
  devLogin: env.DEV_LOGIN === '1', // local testing only: sign in without Google
  staffPasscode: env.STAFF_PASSCODE || '', // 8+ characters; lets WAVHub staff add and edit places
  backupToken: env.BACKUP_TOKEN || '', // 24+ characters; lets the off-site backup job download the reviews
  // Default view: whole Philippines
  defaultCenter: [122.0, 12.3],
  defaultZoom: 5.4,
  bounds: [114.0, 4.2, 127.2, 21.4],
};
