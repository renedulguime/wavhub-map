import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';
// WAVHub Map web app
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const fmtKm = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`);
const fmtTime = (s) => {
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim();
};
const fmtDist = (m) => (m == null ? '' : fmtKm(m / 1000));
/** Clock time N seconds from now, e.g. "3:45 PM". */
const fmtClock = (secondsFromNow) => new Date(Date.now() + secondsFromNow * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const prettyCat = (c) => (c ? c.split('=')[1].replaceAll('_', ' ') : '');
const params = new URLSearchParams(location.search);

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Error ${res.status}`);
  return json;
}

// ---------------- state ----------------
const store = (() => { try { return window.localStorage; } catch { return null; } })();
const saved = (k, d) => { try { return store?.getItem(`wavhub:${k}`) ?? d; } catch { return d; } };
const save = (k, v) => { try { store?.setItem(`wavhub:${k}`, v); } catch { /* private mode */ } };

const cfg = window.__WAVMAP_CONFIG__ || await api('/config.json'); // normally written into the page by the server
const state = {
  theme: params.get('style') || saved('theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  lang: saved('lang', 'en'),
  buildings3d: saved('3d', '0') === '1',
  mode: saved('mode', 'car'),
  traffic: !!cfg.traffic && params.get('traffic') === '1',
  terrain: !!cfg.terrain && (params.get('terrain') === '1' || saved('terrain', '0') === '1'),
  svCoverage: !!cfg.mapillary && saved('svCoverage', '0') === '1',
  svOpen: false,
  routesOn: !!cfg.transit && (params.get('routes') === '1' || params.has('route') || saved('ptRoutes', '0') === '1'),
  boundaries: !!cfg.areas && (params.get('boundaries') === '1' || saved('boundaries', '0') === '1'),
  routesAt: null, // where the user last asked "which routes pass here?"
  transit: params.get('transit') === '1' || saved('transit', '0') === '1',
  biking: params.get('biking') === '1' || saved('biking', '0') === '1',
  nav: null, // active turn-by-turn session
  stops: [null, null], // {lon, lat, label}
  routes: [],
  activeRoute: 0,
  measuring: false,
  measurePts: [],
};
document.title = cfg.brand;
$('#brand-name').textContent = cfg.brand;
if (params.get('embed') === '1') document.body.classList.add('embed');

// ---------------- map ----------------
const styleUrl = () => `/styles/${state.theme}.json?lang=${state.lang}${state.buildings3d ? '&3d=1' : ''}`;
const hashView = location.hash.match(/map=([\d.]+)\/(-?[\d.]+)\/(-?[\d.]+)/);
const map = new maplibregl.Map({
  container: 'map',
  style: styleUrl(),
  center: hashView ? [Number(hashView[3]), Number(hashView[2])] : cfg.center,
  zoom: hashView ? Number(hashView[1]) : cfg.zoom,
  maxBounds: [[cfg.bounds[0] - 6, cfg.bounds[1] - 5], [cfg.bounds[2] + 6, cfg.bounds[3] + 5]],
  hash: 'map',
  attributionControl: false,
  pitch: state.buildings3d ? 45 : 0,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
const geolocate = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true });
map.addControl(geolocate, 'top-right');
map.addControl(new maplibregl.FullscreenControl(), 'top-right');
// On a phone the panel is a bottom sheet, so the credits go to the top; on a desktop the panel is on the left.
const onPhone = matchMedia('(max-width: 640px)').matches;
map.addControl(new maplibregl.AttributionControl({ compact: true }), onPhone ? 'top-left' : 'bottom-right');
if (!onPhone) map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
if (onPhone) map.once('load', () => { const a = document.querySelector('.maplibregl-ctrl-attrib'); a?.classList.remove('maplibregl-compact-show'); a?.removeAttribute('open'); });
// a thin bar while map data is still coming in (only if it takes a moment)
let loadTimer = null;
map.on('dataloading', () => { loadTimer ||= setTimeout(() => $('#loadbar').classList.remove('hidden'), 300); });
map.on('idle', () => { clearTimeout(loadTimer); loadTimer = null; $('#loadbar').classList.add('hidden'); });
let userPos = null;
geolocate.on('geolocate', (e) => { userPos = [e.coords.longitude, e.coords.latitude]; });

const applyThemeUi = () => {
  document.documentElement.dataset.theme = state.theme === 'dark' || state.theme === 'satellite' ? 'dark' : 'light';
};
applyThemeUi();

// overlay sources are re-added after every style change
const overlays = {
  route: { type: 'FeatureCollection', features: [] },
  iso: { type: 'FeatureCollection', features: [] },
  measure: { type: 'FeatureCollection', features: [] },
  nearby: { type: 'FeatureCollection', features: [] },
  ptroute: { type: 'FeatureCollection', features: [] }, // the selected jeepney / bus route and its stops
  custom: { type: 'FeatureCollection', features: [] }, // WAVHub's own places
};
function addOverlays() {
  for (const [id, data] of Object.entries(overlays)) {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data });
  }
  const add = (layer) => !map.getLayer(layer.id) && map.addLayer(layer);
  add({ id: 'iso-fill', type: 'fill', source: 'iso', paint: { 'fill-color': ['get', 'fillColor'], 'fill-opacity': 0.18 } });
  add({ id: 'iso-line', type: 'line', source: 'iso', paint: { 'line-color': ['get', 'color'], 'line-width': 1.5 } });
  add({ id: 'route-alt', type: 'line', source: 'route', filter: ['!=', ['get', 'active'], true], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#8fa8cc', 'line-width': 6, 'line-opacity': 0.85 } });
  add({ id: 'route-case', type: 'line', source: 'route', filter: ['==', ['get', 'active'], true], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0a4fc4', 'line-width': 9 } });
  add({ id: 'route-line', type: 'line', source: 'route', filter: ['==', ['get', 'active'], true], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1f7bff', 'line-width': 6 } });
  const isLine = ['!=', ['geometry-type'], 'Point'];
  const isPoint = ['==', ['geometry-type'], 'Point'];
  add({ id: 'ptroute-case', type: 'line', source: 'ptroute', filter: isLine, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 9 } });
  add({ id: 'ptroute-line', type: 'line', source: 'ptroute', filter: isLine, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'colour'], 'line-width': 5 } });
  add({ id: 'ptroute-stop', type: 'circle', source: 'ptroute', filter: isPoint, minzoom: 11, paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2.5, 16, 6], 'circle-color': '#ffffff', 'circle-stroke-color': ['get', 'colour'], 'circle-stroke-width': 2 } });
  add({ id: 'ptroute-stop-label', type: 'symbol', source: 'ptroute', filter: isPoint, minzoom: 14.5, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-offset': [0, 1], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#1b1f24', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 } });
  // WAVHub's own places: a ringed dot (purple when staff-only) with the name always shown from zoom 12
  add({ id: 'custom-pt', type: 'circle', source: 'custom', paint: {
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['get', 'bulk'], 0, 3.5], 9, ['case', ['get', 'bulk'], 0, 5], 11, ['case', ['get', 'bulk'], 3.5, 5.6], 13, 6, 16, 8],
    'circle-color': ['case', ['get', 'staff'], '#7048e8', '#0f6fff'],
    'circle-stroke-color': '#ffffff', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['get', 'bulk'], 0, 1.5], 9, ['case', ['get', 'bulk'], 0, 2], 11, ['case', ['get', 'bulk'], 1.2, 2.5], 14, 3],
  } });
  add({ id: 'custom-label', type: 'symbol', source: 'custom', minzoom: 11, layout: {
    'text-field': ['step', ['zoom'], ['case', ['get', 'bulk'], '', ['get', 'name']], 15.5, ['get', 'name']], 'text-font': ['Noto Sans Bold'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-max-width': 9, 'text-optional': true,
  }, paint: { 'text-color': ['case', ['get', 'staff'], '#5f3dc4', '#0a4fc4'], 'text-halo-color': '#ffffff', 'text-halo-width': 1.8 } });
  add({ id: 'measure-line', type: 'line', source: 'measure', paint: { 'line-color': '#e0464a', 'line-width': 2.5, 'line-dasharray': [2, 1] } });
  add({ id: 'measure-pt', type: 'circle', source: 'measure', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#e0464a', 'circle-stroke-width': 2 } });
  add({ id: 'nearby-pt', type: 'circle', source: 'nearby', paint: { 'circle-radius': 7, 'circle-color': '#0f6fff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
  add({ id: 'nearby-label', type: 'symbol', source: 'nearby', layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top' }, paint: { 'text-color': '#0a4fc4', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
}
const setOverlay = (id, data) => {
  overlays[id] = data;
  map.getSource(id)?.setData(data);
};
map.on('style.load', addOverlays);

// ---------------- live traffic ----------------
// A transparent raster overlay from the traffic provider, drawn under the labels and refreshed
// every couple of minutes. Only offered when the server has a traffic source configured.
/** The first name layer of the base map: overlays are added under it so names stay readable. */
const firstLabelLayer = () => map.getStyle().layers.find((l) => l.type === 'symbol' && l.source === 'wavhub')?.id;
/** Traffic is drawn when the user switched it on, or by itself while a driving route is shown. */
const trafficOn = () => !!cfg.traffic && (state.traffic || !!state.trafficAuto);
function setTrafficAuto(on) {
  if (!cfg.traffic || !!state.trafficAuto === on) return;
  state.trafficAuto = on;
  try { applyTraffic(); } catch { /* style not ready yet: the style.load handler draws it */ }
}
function applyTraffic() {
  if (map.getLayer('traffic')) map.removeLayer('traffic');
  if (map.getSource('traffic')) map.removeSource('traffic');
  $('#traffic-legend').classList.toggle('hidden', !trafficOn());
  if (!trafficOn()) return;
  map.addSource('traffic', {
    type: 'raster', tiles: [cfg.traffic.url.startsWith('/') ? location.origin + cfg.traffic.url : cfg.traffic.url], tileSize: cfg.traffic.tileSize || 256,
    maxzoom: cfg.traffic.maxzoom || 18, attribution: cfg.traffic.attribution,
  });
  // below the first label layer so street and place names stay readable
  const firstLabel = firstLabelLayer();
  // With a route on screen the colours go on top of the blue line - otherwise the line would hide
  // exactly the traffic that matters, the one on your own way.
  const onTop = state.trafficAuto && map.getLayer('route-line');
  map.addLayer({ id: 'traffic', type: 'raster', source: 'traffic', minzoom: 6, paint: { 'raster-opacity': onTop ? 1 : 0.9, 'raster-fade-duration': 0 } }, onTop ? undefined : firstLabel);
}
map.on('style.load', applyTraffic);
if (cfg.traffic) {
  setInterval(() => {
    if (trafficOn() && !document.hidden && map.isStyleLoaded()) applyTraffic();
  }, (cfg.traffic.refreshSeconds || 120) * 1000);
}

// ---------------- transit and biking layers ----------------
// Drawn from WAVHub's own vector tiles: nothing extra is downloaded, the data is already in the map.
function applyThematic() {
  for (const id of ['transit-case', 'transit-line', 'transit-stop', 'biking-case', 'biking-line']) if (map.getLayer(id)) map.removeLayer(id);
  if (!map.getSource('wavhub')) return;
  const firstLabel = firstLabelLayer();
  const line = (id, filter, color, width, extra = {}) => map.addLayer({
    id, type: 'line', source: 'wavhub', 'source-layer': 'transportation', filter,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': color, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, width * 0.5, 14, width, 18, width * 2.2], ...extra },
  }, firstLabel);
  if (state.biking) {
    const f = ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']];
    line('biking-case', f, '#ffffff', 4.5);
    line('biking-line', f, '#2f9e44', 2.6);
  }
  if (state.transit) {
    const f = ['in', ['get', 'class'], ['literal', ['rail', 'transit']]];
    line('transit-case', f, '#ffffff', 5);
    line('transit-line', f, '#c2255c', 3);
    map.addLayer({
      id: 'transit-stop', type: 'symbol', source: 'wavhub', 'source-layer': 'poi', minzoom: 10,
      filter: ['in', ['get', 'class'], ['literal', ['railway', 'bus', 'ferry_terminal', 'airport']]],
      layout: {
        'icon-image': ['coalesce', ['image', ['concat', 'poi-', ['get', 'subclass']]], ['image', ['concat', 'poi-', ['get', 'class']]], ['image', 'poi-default']],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.7, 15, 1],
        // rail stations always show; bus stops only when zoomed in, or the map would be all icons
        'symbol-sort-key': ['match', ['get', 'class'], 'railway', 0, 'airport', 1, 'ferry_terminal', 2, 5],
        'text-field': ['step', ['zoom'], '', 12, ['coalesce', ['get', `name:${state.lang}`], ['get', 'name']]],
        'text-font': ['Noto Sans Bold'], 'text-size': 11.5, 'text-optional': true,
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'], 'text-radial-offset': 1.05, 'text-justify': 'auto',
      },
      paint: {
        'text-color': ['dark', 'satellite'].includes(state.theme) ? '#ffffff' : '#a61e4d',
        'text-halo-color': ['dark', 'satellite'].includes(state.theme) ? 'rgba(0,0,0,0.85)' : '#ffffff', 'text-halo-width': 1.6,
        'icon-opacity': ['step', ['zoom'], ['match', ['get', 'class'], 'bus', 0, 1], 15, 1],
        'text-opacity': ['step', ['zoom'], ['match', ['get', 'class'], 'bus', 0, 1], 15, 1],
      },
    });
  }
}
map.on('style.load', applyThematic);

// ---------------- jeepney and bus routes ----------------
// The network comes from WAVHub's own route tiles (built from OpenStreetMap route relations).
const PT_COLORS = { jeepney: '#e8590c', bus: '#1971c2', uv: '#7048e8', p2p: '#0c8599', rail: '#c2255c', ferry: '#1098ad' };
const PT_LABELS = { jeepney: 'Jeepney', bus: 'Bus', uv: 'UV Express', p2p: 'P2P bus', rail: 'Train', ferry: 'Ferry' };
const PT_ICONS = { jeepney: '🚙', bus: '🚌', uv: '🚐', p2p: '🚍', rail: '🚆', ferry: '⛴️' };
function applyRoutes() {
  for (const id of ['pt-case', 'pt-line']) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource('pt')) map.removeSource('pt');
  $('#pt-legend').classList.toggle('hidden', !(state.routesOn && cfg.transit));
  if (!state.routesOn || !cfg.transit) return;
  map.addSource('pt', { type: 'vector', url: '/transit.json' });
  const firstLabel = firstLabelLayer();
  // busier corridors (more routes on the same road) are drawn thicker
  const width = (lo, hi, base, per, max) => ['interpolate', ['linear'], ['zoom'], 7, lo, 11, hi, 16, ['min', max, ['+', base, ['*', per, ['get', 'n']]]]];
  map.addLayer({ id: 'pt-case', type: 'line', source: 'pt', 'source-layer': 'routes', minzoom: 11, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-opacity': 0.8, 'line-width': width(1.5, 3, 4.5, 0.45, 13) } }, firstLabel);
  map.addLayer({ id: 'pt-line', type: 'line', source: 'pt', 'source-layer': 'routes', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['match', ['get', 'k'], ...Object.entries(PT_COLORS).flat(), '#6b7280'],
      'line-opacity': 0.85, 'line-width': width(0.8, 1.8, 2.5, 0.4, 10),
    } }, firstLabel);
}
map.on('style.load', applyRoutes);
map.on('click', 'pt-line', (e) => showRoutesAt(e.lngLat.lng, e.lngLat.lat));
map.on('mouseenter', 'pt-line', () => { if (!state.measuring) map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'pt-line', () => { if (!state.measuring) map.getCanvas().style.cursor = ''; });

// ---------------- official areas (PSGC) and their boundaries ----------------
// Regions, provinces, cities/municipalities and barangays with their PSGC codes (PSA), boundaries from
// NAMRIA and PSA via OCHA. The lines are indicative - good for "which barangay is this?", not for land disputes.
const AREA_LEVELS = { region: 'Region', province: 'Province', district: 'District', city: 'City', municipality: 'Municipality', submunicipality: 'Sub-municipality', barangay: 'Barangay' };
const AREA_TILE_LAYERS = ['region', 'province', 'citymun', 'barangay'];
let shownArea = null; // the area whose card is open (highlighted on the map)
const areaFilter = () => ['==', ['get', 'code'], shownArea?.code || ''];
function applyAreas() {
  for (const l of [...AREA_TILE_LAYERS, 'barangay_label']) for (const id of [`area-${l}`, `area-hl-fill-${l}`, `area-hl-line-${l}`]) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource('areas')) map.removeSource('areas');
  if (!cfg.areas || (!state.boundaries && !shownArea)) return;
  map.addSource('areas', { type: 'vector', url: '/boundaries.json' });
  const firstLabel = firstLabelLayer();
  const onDark = ['dark', 'satellite'].includes(state.theme);
  const color = onDark ? '#e599f7' : '#862e9c';
  if (state.boundaries) {
    const line = (l, minzoom, width, extra = {}) => map.addLayer({
      id: `area-${l}`, type: 'line', source: 'areas', 'source-layer': l, minzoom,
      paint: { 'line-color': color, 'line-width': width, ...extra },
    }, firstLabel);
    line('barangay', 12, ['interpolate', ['linear'], ['zoom'], 12, 0.5, 16, 1.2], { 'line-opacity': 0.75, 'line-dasharray': [3, 2] });
    line('citymun', 8, ['interpolate', ['linear'], ['zoom'], 8, 0.5, 12, 1.4, 16, 2.2], { 'line-opacity': 0.85 });
    line('province', 5, ['interpolate', ['linear'], ['zoom'], 5, 0.8, 10, 2, 16, 3], { 'line-opacity': 0.9 });
    line('region', 4, ['interpolate', ['linear'], ['zoom'], 4, 1, 10, 2.6, 16, 3.6]);
    map.addLayer({
      id: 'area-barangay_label', type: 'symbol', source: 'areas', 'source-layer': 'barangay_label', minzoom: 13,
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10, 16, 12.5], 'text-transform': 'uppercase', 'text-letter-spacing': 0.06, 'text-max-width': 7 },
      paint: { 'text-color': color, 'text-halo-color': onDark ? 'rgba(0,0,0,0.85)' : '#ffffff', 'text-halo-width': 1.5 },
    });
  }
  // the highlighted area: the same code is looked for in every level's layer
  for (const l of AREA_TILE_LAYERS) {
    map.addLayer({ id: `area-hl-fill-${l}`, type: 'fill', source: 'areas', 'source-layer': l, filter: areaFilter(), paint: { 'fill-color': '#ae3ec9', 'fill-opacity': 0.13 } }, firstLabel);
    map.addLayer({ id: `area-hl-line-${l}`, type: 'line', source: 'areas', 'source-layer': l, filter: areaFilter(), paint: { 'line-color': onDark ? '#f3d9fa' : '#862e9c', 'line-width': 2.6 } }, firstLabel);
  }
}
map.on('style.load', applyAreas);
function highlightArea(area) {
  shownArea = area;
  if (area && !map.getSource('areas')) return applyAreas();
  for (const l of AREA_TILE_LAYERS) for (const id of [`area-hl-fill-${l}`, `area-hl-line-${l}`]) if (map.getLayer(id)) map.setFilter(id, areaFilter());
}
const areaPath = (w, skip) => ['barangay', 'citymun', 'province', 'region'].map((k) => w?.[k]).filter((x) => x && x.code !== skip).map((x) => x.name).join(', ');
const areaItem = (a) => ({ ...a, area: true, tag: '🗺️', category: null, address: [AREA_LEVELS[a.level], areaPath(a.within, a.code), `PSGC ${a.code}`].filter(Boolean).join(' · ') });

/** Opens the card of an official area and outlines it on the map. */
async function showArea(code, { fly = true } = {}) {
  let a;
  try { a = await api(`/api/psgc/${code}?children=1`); } catch { toast('No official area with that PSGC code'); return; }
  endMovePin();
  resultsEl.replaceChildren();
  clearNearby();
  clearRoute();
  state.routesAt = null;
  placeMarker?.remove();
  currentPlace = null;
  q.value = a.name;
  highlightArea(a);
  if (fly && a.bbox) {
    const phone = innerWidth <= 640;
    map.fitBounds([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]], { maxZoom: 16, duration: 900,
      padding: phone ? { top: 70, bottom: Math.round(innerHeight * 0.45), left: 30, right: 30 } : { top: 70, bottom: 70, left: 430, right: 70 } });
  }
  const n = (v) => Number(v).toLocaleString();
  const w = a.within || {};
  const rows = [
    ['PSGC code', a.code],
    ['Old code', a.old_code],
    ['Population', a.population ? `${n(a.population)} (2024 census)` : null],
    ['City class', a.city_class],
    ['Income class', a.income_class],
    ['Urban / rural', { U: 'Urban', R: 'Rural' }[a.urban_rural] || a.urban_rural],
    ['Land area', a.area_km2 ? `about ${n(a.area_km2)} km²` : null],
  ].filter(([, v]) => v);
  const parents = [['City / municipality', w.citymun], ['Province', w.province], ['Region', w.region]].filter(([, x]) => x && x.code !== a.code);
  const kids = a.children || [];
  const kidWord = kids.length && kids.every((k) => k.level === 'barangay') ? 'barangays' : a.level === 'region' ? 'provinces and districts' : kids.some((k) => k.level === 'barangay') ? 'barangays and districts' : 'cities and municipalities';
  const box = $('#place');
  box.dataset.key = `area:${a.code}`;
  box.innerHTML = `
    <div class="cat"><span class="own-tag" style="color:#862e9c">Official area</span> · ${esc(AREA_LEVELS[a.level] || a.level)}</div>
    <h2>${esc(a.name)}</h2>
    <div class="addr">${esc(areaPath(w, a.code))}</div>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}
      ${parents.map(([k, x]) => `<dt>${k}</dt><dd><a href="#" data-area="${x.code}">${esc(x.name)}</a></dd>`).join('')}</dl>
    <div class="actions">
      <button class="btn primary" data-a="code">Copy PSGC code</button>
      ${a.center ? '<button class="btn" data-a="to">Directions</button>' : ''}
      <button class="btn" data-a="share">Share</button>
    </div>
    ${kids.length ? `<details class="area-kids"><summary>${kids.length} ${kidWord}</summary><ul>${kids.map((k) => `<li><a href="#" data-area="${k.code}">${esc(k.name)}</a>${k.population ? `<span>${n(k.population)}</span>` : ''}</li>`).join('')}</ul></details>` : ''}
    <p class="area-note">${a.bbox ? 'The outline is indicative, not a legal boundary.' : 'No boundary shape is available for this area yet.'} Boundaries: NAMRIA and PSA via OCHA. Codes and population: PSA, PSGC ${esc(cfg.areas?.psgc_release || '')}.</p>`;
  box.classList.remove('hidden');
  addCardClose(box);
  box.querySelector('[data-a=code]').onclick = () => copy(a.code);
  box.querySelector('[data-a=share]').onclick = () => share(`${location.origin}/?area=${a.code}`, a.name);
  const to = box.querySelector('[data-a=to]');
  if (to) to.onclick = () => openDirections(null, { lon: a.center[0], lat: a.center[1], label: a.name });
  for (const link of box.querySelectorAll('[data-area]')) link.onclick = (e) => { e.preventDefault(); showArea(link.dataset.area); };
  showSearchView();
}
/** Right-click > "Which barangay is this?" */
async function areaAt(lon, lat) {
  try {
    const { area } = await api(`/api/psgc/locate?lon=${lon.toFixed(6)}&lat=${lat.toFixed(6)}`);
    if (!area) return toast('No barangay here (sea, or outside the Philippines)', 3500);
    showArea(area.code, { fly: false });
  } catch (e) { toast(e.message); }
}
/** Adds the official barangay / city / province / region (with PSGC codes) to an open place card. */
async function loadOfficialArea(p, box) {
  if (!cfg.areas) return;
  const key = box.dataset.key;
  let area;
  try { ({ area } = await api(`/api/psgc/locate?lon=${p.lon.toFixed(6)}&lat=${p.lat.toFixed(6)}`)); } catch { return; }
  const slot = box.querySelector('#place-official');
  if (!area || !slot || box.dataset.key !== key) return;
  const rows = [['Barangay', area.barangay], ['City / municipality', area.citymun], ['Province', area.province], ['Region', area.region]].filter(([, x]) => x);
  // the official names replace the looser ones that came with the map data
  for (const dt of box.querySelectorAll('dl > dt')) if (['Barangay', 'City', 'Province'].includes(dt.textContent)) { dt.nextElementSibling?.remove(); dt.remove(); }
  slot.innerHTML = `<div class="official-title">Official area <span>PSGC</span></div>
    <dl>${rows.map(([k, x]) => `<dt>${k}</dt><dd><a href="#" data-area="${x.code}">${esc(x.name)}</a> <code>${x.code}</code></dd>`).join('')}</dl>`;
  for (const link of slot.querySelectorAll('[data-area]')) link.onclick = (e) => { e.preventDefault(); showArea(link.dataset.area); };
  slot.classList.remove('hidden');
}
if (cfg.areas && /^\d{10}$/.test(params.get('area') || '')) map.once('load', () => showArea(params.get('area')));

const routeItem = (r) => ({
  ...r, route: true, tag: PT_ICONS[r.kind] || '🚌',
  name: [r.ref, r.name].filter(Boolean).join(' · ') || `${PT_LABELS[r.kind] || 'Route'} ${r.id}`,
  category: null,
  address: [PT_LABELS[r.kind], r.from && r.to ? `${r.from} → ${r.to}` : null, r.operator].filter(Boolean).join(' · '),
});
function showSearchView() {
  $('#view-route').classList.add('hidden');
  $('#view-search').classList.remove('hidden');
  $('#panel').classList.remove('collapsed');
}
/** List every route that passes the clicked point. */
async function showRoutesAt(lon, lat, keepRadius) {
  if (!cfg.transit) return;
  // how far from the click we still count a road as "here": about 12 screen pixels
  const metersPerPixel = (40075016.7 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
  // coming back from a route (the map has zoomed out to fit it) keeps the radius of the original click
  const radius = keepRadius || Math.round(Math.max(20, Math.min(300, metersPerPixel * 12)));
  try {
    const { routes } = await api(`/api/transit/near?lon=${lon.toFixed(6)}&lat=${lat.toFixed(6)}&radius=${radius}`);
    showSearchView();
    clearNearby();
    $('#place').classList.add('hidden');
    state.routesAt = { lon, lat, radius };
    if (!routes.length) {
      resultsEl.replaceChildren(el('li', { className: 'note', textContent: 'No mapped jeepney or bus route passes this spot. Routes come from OpenStreetMap, so some are not mapped yet.' }));
      return;
    }
    renderResults([{ header: `${routes.length} route${routes.length > 1 ? 's' : ''} pass here` }, ...routes.map(routeItem)], resultsEl, (r) => showRoute(r.id));
    lastResults = [];
  } catch (e) { toast(e.message); }
}
function clearRoute() {
  setOverlay('ptroute', { type: 'FeatureCollection', features: [] });
}
/** Draw one route with its stops and show its details. */
async function showRoute(id) {
  try {
    const r = await api(`/api/transit/route/${id}`);
    const colour = r.colour || PT_COLORS[r.kind] || '#1971c2';
    setOverlay('ptroute', { type: 'FeatureCollection', features: [
      { type: 'Feature', properties: { colour }, geometry: r.geometry },
      ...r.stops.map((s, i) => ({ type: 'Feature', properties: { name: s.name || '', i, colour }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })),
    ] });
    map.fitBounds([[r.bounds[0], r.bounds[1]], [r.bounds[2], r.bounds[3]]], { padding: { top: 60, bottom: 60, left: innerWidth > 640 ? 420 : 40, right: 60 }, maxZoom: 16 });
    showSearchView();
    resultsEl.replaceChildren();
    placeMarker?.remove();
    const rows = [
      ['Operator', r.operator], ['Network', r.network], ['Via', r.via],
      ['Every', r.interval ? `${r.interval}${/^\d+$/.test(r.interval) ? ' min' : ''}` : null],
      ['Fare', r.fee && r.fee !== 'yes' ? r.fee : null], ['Hours', r.hours],
      ['Length', r.length_km ? `${r.length_km} km` : null], ['Stops', r.stops.length || null],
    ].filter(([, v]) => v);
    const named = r.stops.filter((s) => s.name);
    const box = $('#place');
    box.dataset.key = `route:${r.id}`;
    box.innerHTML = `
      <div class="pt-chip"><i style="background:${esc(colour)}"></i>${esc(PT_LABELS[r.kind] || 'Route')}${r.ref ? ` · ${esc(r.ref)}` : ''}</div>
      <h2>${esc(r.name || r.ref || `Route ${r.id}`)}</h2>
      ${r.from || r.to ? `<div class="route-ends">${esc(r.from || '?')} → ${esc(r.to || '?')}</div>` : ''}
      <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <div class="actions">
        ${state.routesAt ? '<button class="btn primary" data-a="back">← Routes here</button>' : ''}
        <button class="btn" data-a="clear">Clear</button>
        <button class="btn" data-a="share">Share</button>
        <a class="btn" href="${esc(r.osm)}" target="_blank" rel="noopener">OSM</a>
      </div>
      ${named.length ? `<ol class="stops-list">${named.map((s) => `<li data-lon="${s.lon}" data-lat="${s.lat}">${esc(s.name)}</li>`).join('')}</ol>` : ''}`;
    box.classList.remove('hidden');
    q.value = '';
    const back = box.querySelector('[data-a=back]');
    if (back) back.onclick = () => { clearRoute(); showRoutesAt(state.routesAt.lon, state.routesAt.lat, state.routesAt.radius); };
    box.querySelector('[data-a=clear]').onclick = () => { clearRoute(); box.classList.add('hidden'); };
    box.querySelector('[data-a=share]').onclick = () => share(`${location.origin}/?route=${r.id}`, r.name || 'Route');
    box.querySelectorAll('.stops-list li').forEach((li) => { li.onclick = () => map.flyTo({ center: [Number(li.dataset.lon), Number(li.dataset.lat)], zoom: 17 }); });
  } catch (e) { toast(e.message); }
}

// ---------------- terrain (hillshade + 3D) ----------------
// Elevation tiles are fetched by the browser straight from the terrain provider.
function applyTerrain() {
  if (map.getTerrain?.()) map.setTerrain(null);
  if (map.getLayer('hillshade')) map.removeLayer('hillshade');
  for (const id of ['dem', 'dem3d']) if (map.getSource(id)) map.removeSource(id);
  if (!state.terrain || !cfg.terrain) return;
  const dem = { type: 'raster-dem', tiles: [cfg.terrain.url], tileSize: 256, maxzoom: cfg.terrain.maxzoom || 13, encoding: cfg.terrain.encoding || 'terrarium', attribution: cfg.terrain.attribution };
  map.addSource('dem', dem);
  map.addSource('dem3d', { ...dem }); // MapLibre wants separate sources for shading and for 3D
  const dark = ['dark', 'satellite'].includes(state.theme);
  // shade the land but keep water, roads and labels on top
  const before = map.getLayer('water') ? 'water' : map.getStyle().layers.find((l) => l.type === 'line' && l.source === 'wavhub')?.id;
  map.addLayer({
    id: 'hillshade', type: 'hillshade', source: 'dem',
    paint: {
      'hillshade-exaggeration': state.theme === 'satellite' ? 0.3 : 0.5,
      'hillshade-shadow-color': dark ? '#000000' : '#4a4337',
      'hillshade-highlight-color': dark ? '#5d6470' : '#ffffff',
      'hillshade-accent-color': dark ? '#101216' : '#6b6456',
    },
  }, before);
  map.setTerrain({ source: 'dem3d', exaggeration: 1.4 });
}
map.on('style.load', applyTerrain);

function setStyle() {
  save('theme', state.theme); save('lang', state.lang); save('3d', state.buildings3d ? '1' : '0');
  applyThemeUi();
  map.setStyle(styleUrl());
  renderThemes();
}

// ---------------- markers ----------------
const pin = (cls = '', text = '') => {
  const n = el('div', { className: `wavhub-pin ${cls}` });
  if (text) n.append(el('span', { textContent: text }));
  return n;
};
let placeMarker = null;
const stopMarkers = [];

// ---------------- search ----------------
const q = $('#q');
const resultsEl = $('#results');
let lastResults = [];

const focusParams = () => {
  const c = map.getZoom() >= 9 ? map.getCenter() : userPos ? { lng: userPos[0], lat: userPos[1] } : null;
  return c ? `&lon=${c.lng.toFixed(5)}&lat=${c.lat.toFixed(5)}` : '';
};

// what kind of place a result is, at a glance
const KIND_ICONS = [
  [/restaurant|fast_food|food_court/, '🍴'], [/cafe|coffee/, '☕'], [/bar|pub|nightclub/, '🍺'], [/pharmacy|chemist/, '💊'],
  [/hospital|clinic|doctors|dentist/, '🏥'], [/bank|atm|money/, '🏧'], [/fuel|charging/, '⛽'], [/school|university|college|kindergarten/, '🎓'],
  [/hotel|motel|guest_house|hostel|resort/, '🏨'], [/supermarket|convenience|mall|marketplace|department_store|grocery/, '🛒'],
  [/place_of_worship|church|mosque/, '⛪'], [/park|garden|playground|nature/, '🌳'], [/bus|station|terminal|ferry|airport|aerodrome/, '🚌'],
  [/police|fire_station|townhall|government|courthouse/, '🏛️'], [/parking/, '🅿️'], [/beach|attraction|museum|viewpoint/, '🏖️'],
];
function kindIcon(r) {
  if (r.coords) return '🎯';
  const c = `${r.category || ''} ${r.type || ''}`;
  for (const [re, icon] of KIND_ICONS) if (re.test(c)) return icon;
  if (/^highway=|street|road/.test(c)) return '🛣️';
  if (/city|town|village|suburb|locality|quarter|neighbourhood|county|state|district/.test(c)) return '🏙️';
  return '📍';
}
/** The name with the words being typed marked, so the eye finds why a row matched. */
function markTyped(name, target) {
  const safe = esc(name);
  if (target !== resultsEl) return safe;
  const words = q.value.trim().split(/\s+/).filter((w) => w.length > 1).map((w) => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length ? safe.replace(new RegExp(`(${words.join('|')})`, 'gi'), '<mark>$1</mark>') : safe;
}
let hoverMarker = null;
function hoverPin(r) {
  hoverMarker?.remove();
  hoverMarker = r ? new maplibregl.Marker({ element: pin('gray') }).setLngLat([r.lon, r.lat]).addTo(map) : null;
}
const canHover = matchMedia('(hover: hover)').matches;
function renderResults(list, target = resultsEl, onPick = showPlace) {
  hoverPin(null);
  target.replaceChildren(...list.map((r, i) => {
    if (r.header) return el('li', { className: 'hdr', textContent: r.header });
    const li = el('li', { role: 'option' });
    li.innerHTML = `<span class="t"><span class="tag">${r.tag || kindIcon(r)}</span>${markTyped(r.name, target)}${r.distance_m != null ? `<span class="d">${fmtDist(r.distance_m)}</span>` : ''}</span>
      <span class="s">${esc([prettyCat(r.category), r.address].filter(Boolean).join(' · '))}</span>`;
    li.onclick = () => { hoverPin(null); onPick(r, i); };
    if (canHover && Number.isFinite(r.lon) && Number.isFinite(r.lat)) { li.onmouseenter = () => hoverPin(r); li.onmouseleave = () => hoverPin(null); }
    return li;
  }));
  decorateRatings(list, target);
}

// ---- saved places and recent searches (kept in this browser only) ----
const readList = (k) => { try { return JSON.parse(saved(k, '[]')) || []; } catch { return []; } };
// ckey = "C<id>" for one of WAVHub's own places; osm = "W123" for OpenStreetMap places
const placeKey = (p) => p.ckey || p.osm || `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
const slim = (p) => ({ id: p.id, ckey: p.ckey, osm: p.osm, pin_corrected: p.pin_corrected, name: p.name, address: p.address, category: p.category, type: p.type,
  barangay: p.barangay, city: p.city, province: p.province, postcode: p.postcode, lon: p.lon, lat: p.lat, details: p.details });
const isSaved = (p) => readList('saved').some((s) => placeKey(s) === placeKey(p));
function toggleSaved(p) {
  const list = readList('saved').filter((s) => placeKey(s) !== placeKey(p));
  const nowSaved = list.length === readList('saved').length;
  if (nowSaved) list.unshift(slim(p));
  save('saved', JSON.stringify(list.slice(0, 100)));
  return nowSaved;
}
function addRecent(p) {
  if (!p?.name) return;
  const list = readList('recent').filter((s) => placeKey(s) !== placeKey(p));
  list.unshift(slim(p));
  save('recent', JSON.stringify(list.slice(0, 8)));
}
/** Shown when the search box is empty: saved places first, then recent searches. */
function renderHome() {
  const savedList = readList('saved');
  const recent = readList('recent').filter((r) => !savedList.some((s) => placeKey(s) === placeKey(r)));
  const items = [
    ...(savedList.length ? [{ header: 'Saved places' }, ...savedList.map((p) => ({ ...p, tag: '★' }))] : []),
    ...(recent.length ? [{ header: 'Recent' }, ...recent.map((p) => ({ ...p, tag: '🕘' }))] : []),
  ];
  lastResults = items.filter((i) => !i.header);
  renderResults(items);
}

// "14.5547, 121.0244" (lat, lon) or the reverse order -> a coordinate result
function parseCoords(text) {
  const m = text.match(/^\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (!m) return null;
  let [lat, lon] = [Number(m[1]), Number(m[2])];
  if (Math.abs(lat) > 90 || (lat > 100 && Math.abs(lon) <= 90)) [lat, lon] = [lon, lat];
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}
async function showCoords({ lat, lon }, transient = false) {
  let place = { name: `${lat.toFixed(6)}, ${lon.toFixed(6)}`, address: '', lat, lon, osm: null, transient };
  try {
    const r = await api(`/api/reverse?lon=${lon}&lat=${lat}`);
    place = { ...place, address: [r.name, r.address].filter(Boolean).join(', '), barangay: r.barangay, city: r.city, province: r.province, postcode: r.postcode };
  } catch { /* outside the indexed area: still show the point */ }
  showPlace(place);
}

const searchDots = (results) => { if (!activeCategory) setOverlay('nearby', { type: 'FeatureCollection', features: results.filter((r) => r.id != null && Number.isFinite(r.lon)).map((r) => ({ type: 'Feature', properties: { name: r.name, id: r.id }, geometry: { type: 'Point', coordinates: [r.lon, r.lat] } })) }); };
let searchAbort = null;
const runSearch = debounce(async () => {
  searchAbort?.abort();
  searchAbort = new AbortController();
  const { signal } = searchAbort;
  const text = q.value.trim();
  $('#q-wrap').classList.remove('busy');
  if (!text.length) { searchDots([]); renderHome(); return; }
  const coords = parseCoords(text);
  if (coords) {
    lastResults = [{ name: `${coords.lat.toFixed(6)}, ${coords.lon.toFixed(6)}`, address: 'Go to these coordinates', coords }];
    renderResults(lastResults, resultsEl, () => showCoords(coords));
    return;
  }
  if (text.length < 2) { resultsEl.replaceChildren(); return; }
  $('#q-wrap').classList.add('busy');
  try {
    // places, plus jeepney / bus routes whose number, name, end points or operator match
    const [{ results }, routeHits, areaHits] = await Promise.all([
      api(`/api/search?q=${encodeURIComponent(text)}&limit=8${focusParams()}`, { signal }),
      cfg.transit ? api(`/api/transit/search?q=${encodeURIComponent(text)}&limit=5`, { signal }).then((r) => r.routes).catch(() => []) : [],
      // official areas by name, or one area by its 10-digit PSGC code
      !cfg.areas ? [] : /^\d{10}$/.test(text) ? api(`/api/psgc/${text}`, { signal }).then((a) => [a]).catch(() => [])
        : api(`/api/psgc/search?q=${encodeURIComponent(text)}&limit=4`, { signal }).then((r) => r.areas).catch(() => []),
    ]);
    if (q.value.trim() !== text) return;
    $('#q-wrap').classList.remove('busy');
    searchDots(results);
    // WAVHub's own places come first
    const ours = searchOwnPlaces(text);
    const sameSpot = (r) => ours.some((o) => Math.abs(o.lat - r.lat) < 0.0006 && Math.abs(o.lon - r.lon) < 0.0006 && o.name.toLowerCase().includes(String(r.name).toLowerCase()));
    for (let i = results.length - 1; i >= 0; i--) if (sameSpot(results[i])) results.splice(i, 1);
    lastResults = [...ours, ...results];
    const items = [
      ...(ours.length ? [{ header: 'WAVHub places' }, ...ours, ...(results.length ? [{ header: 'Other places' }] : [])] : []),
      ...results,
      ...(areaHits.length ? [{ header: 'Official areas (PSGC)' }, ...areaHits.map(areaItem)] : []),
      ...(routeHits.length ? [{ header: 'Routes' }, ...routeHits.map(routeItem)] : []),
    ];
    renderResults(items, resultsEl, (r) => {
      if (r.area) return showArea(r.code);
      if (!r.route) return showPlace(r);
      state.routesAt = null;
      if (!state.routesOn) { state.routesOn = true; $('#opt-routes').checked = true; save('ptRoutes', '1'); applyRoutes(); }
      showRoute(r.id);
    });
    if (!items.length) resultsEl.replaceChildren(el('li', { className: 'note', textContent: 'No results. Try a street, barangay or city name.' }));
  } catch (e) {
    if (e.name === 'AbortError' || signal.aborted) return; // replaced by a newer search
    $('#q-wrap').classList.remove('busy');
    toast(e.message);
  }
}, 180);
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition; // Chrome, Edge, Android, Safari
const syncClear = () => { $('#q-clear').classList.toggle('hidden', !q.value); $('#q-mic').classList.toggle('hidden', !SpeechRec || !!q.value); };
if (SpeechRec) {
  const mic = $('#q-mic');
  const idle = q.placeholder;
  let rec = null;
  mic.classList.remove('hidden');
  mic.onclick = () => {
    if (rec) return rec.stop();
    rec = new SpeechRec();
    rec.lang = 'en-PH'; // English as spoken here: place names in Filipino come through well
    rec.interimResults = true;
    mic.classList.add('on');
    q.placeholder = 'Listening… say a place';
    rec.onresult = (e) => {
      q.value = [...e.results].map((r) => r[0].transcript).join(' ').trim();
      if (e.results[e.results.length - 1].isFinal) q.dispatchEvent(new Event('input', { bubbles: true }));
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted') return;
      toast(e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'Allow the microphone for this site to search by voice.'
        : e.error === 'no-speech' ? 'Did not hear anything. Tap the microphone and try again.' : 'Voice search is not available right now.', 4000);
    };
    rec.onend = () => { rec = null; mic.classList.remove('on'); q.placeholder = idle; syncClear(); };
    try { rec.start(); } catch { rec = null; mic.classList.remove('on'); q.placeholder = idle; }
  };
}
/** Back to the empty search: no card, no pin, no outline. */
function resetSearch(focus) {
  q.value = '';
  syncClear();
  $('#place').classList.add('hidden');
  placeMarker?.remove();
  currentPlace = null;
  highlightArea(null);
  clearNearby();
  resultsEl.replaceChildren();
  if (focus) q.focus();
  if (browsing) renderBrowse(); else renderHome(); // closing a card goes back to the list it was opened from
}
$('#q-clear').onclick = () => resetSearch(true);
q.addEventListener('input', () => { stopBrowse(); $('#place').classList.add('hidden'); highlightArea(null); syncClear(); runSearch(); });
q.addEventListener('keydown', (e) => {
  const items = [...resultsEl.querySelectorAll('li[role=option]')];
  const at = items.findIndex((li) => li.classList.contains('active'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!items.length) return;
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1;
    items[at]?.classList.remove('active');
    items[next].classList.add('active');
    items[next].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    if (at >= 0) return items[at].click();
    if (!lastResults[0]) return;
    if (lastResults[0].coords) showCoords(lastResults[0].coords); else showPlace(lastResults[0]);
  } else if (e.key === 'Escape') {
    e.stopPropagation();
    if (q.value || !$('#place').classList.contains('hidden')) resetSearch(true); else q.blur();
  }
});
/** The ✕ in the corner of a place or area card. */
function addCardClose(box) {
  const x = el('button', { className: 'place-close', textContent: '✕', title: 'Close' });
  x.setAttribute('aria-label', 'Close');
  x.onclick = () => resetSearch(false);
  box.prepend(x);
  syncClear();
}
// an empty, focused search box offers saved and recent places — but never over a list that is already showing
q.addEventListener('focus', () => {
  if (!q.value.trim() && $('#place').classList.contains('hidden') && !activeCategory && !resultsEl.children.length) renderHome();
});

/** "Open · closes 10:00 PM" for simple opening hours (one daily range, or 24 hours); null when it cannot tell. */
function openStatus(hours) {
  const h = String(hours || '').trim();
  if (!h) return null;
  if (/^(open )?24 ?(hours|hrs|\/ ?7)$/i.test(h) || /^(mo-su )?(24\/7|00:00 ?- ?24:00)$/i.test(h)) return { open: true, text: 'Open 24 hours' };
  const m = h.match(/^(?:mo-su\s+)?(\d{1,2}):(\d{2})\s*(?:-|–|to)\s*(\d{1,2}):(\d{2})$/i);
  if (!m) return null;
  const [hh, mm] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }).split(':').map(Number);
  const now = hh * 60 + mm, from = Number(m[1]) * 60 + Number(m[2]);
  let to = Number(m[3]) * 60 + Number(m[4]);
  if (to <= from) to += 1440; // closes after midnight
  const clock = (t) => { const x = t % 1440, H = Math.floor(x / 60), M = x % 60; return `${H % 12 || 12}:${String(M).padStart(2, '0')} ${H < 12 ? 'AM' : 'PM'}`; };
  const open = (now >= from && now < to) || (now + 1440 >= from && now + 1440 < to);
  return open ? { open: true, text: `Open · closes ${clock(to)}` } : { open: false, text: `Closed · opens ${clock(from)}` };
}
function showPlace(p) {
  endMovePin();
  highlightArea(null);
  resultsEl.replaceChildren();
  clearNearby();
  clearRoute();
  state.routesAt = null;
  if (!p.transient) addRecent(p); // a pin dropped by a stray click is not something to remember
  q.value = p.name;
  placeMarker?.remove();
  placeMarker = new maplibregl.Marker({ element: pin('red') }).setLngLat([p.lon, p.lat]).addTo(map);
  const zoom = { state: 8, county: 10, city: 12, district: 14, locality: 14 }[p.type] || 17;
  // on a phone the panel covers the lower part of the map: show the pin in the visible upper part
  map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), zoom), speed: 1.6, offset: innerWidth <= 640 ? [0, -Math.round(innerHeight * 0.22)] : [0, 0] });
  const d = p.details || {};
  const rows = [
    ['Phone', d.phone || d['contact:phone']],
    ['Website', d.website || d['contact:website']],
    ['Hours', d.opening_hours],
    ['Email', d.email],
    ['Brand', d.brand],
    ['Cuisine', d.cuisine?.replaceAll(';', ', ')],
    ['Barangay', p.barangay],
    ['City', p.city],
    ['Province', p.province],
    ['ZIP', p.postcode],
  ].filter(([, v]) => v);
  // one of WAVHub's own places? (look it up fresh: a saved/recent entry may be out of date)
  const own = p.ckey ? customPlaces.find((c) => c.key === p.ckey) : null;
  if (own) rows.unshift(['Phone', own.phone], ['Website', own.website], ['Hours', own.hours]);
  const shown = rows.filter(([, v]) => v);
  rows.length = 0;
  rows.push(...shown);
  const status = openStatus(own?.hours || d.opening_hours);
  const phone = String(own?.phone || d.phone || d['contact:phone'] || '').split(/[;,/]/)[0].replace(/[^\d+]/g, '');
  const box = $('#place');
  box.dataset.key = placeKey(p);
  box.innerHTML = `
    <div class="media" id="place-media"></div>
    <div class="cat">${own ? `<span class="own-tag">WAVHub place</span>${own.category ? ` · ${esc(own.category)}` : ''}${own.visibility === 'staff' ? ' <span class="staff-tag">🔒 staff only</span>' : ''}` : esc(prettyCat(p.category) || p.type || '')}</div>
    <h2>${esc(p.name)}</h2>
    <div class="rating-line hidden" id="place-rating"></div>
    <div class="addr">${esc(p.address || '')}</div>
    ${status ? `<div class="open-line ${status.open ? 'is-open' : 'is-closed'}">${status.text}</div>` : ''}
    <div class="actions">
      <button class="btn primary" data-a="to">Directions</button>
      <button class="btn" data-a="go" title="Navigate from where you are to this place">▶ Start</button>
      <button class="btn${isSaved(p) ? ' saved' : ''}" data-a="save">${isSaved(p) ? '★ Saved' : '☆ Save'}</button>
      ${phone.length >= 7 ? `<a class="btn" href="tel:${phone}">Call</a>` : ''}
      <button class="btn" data-a="share">Share</button>
    </div>
    <p class="about hidden" id="place-about"></p>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${k === 'Website' ? `<a href="${esc(/^https?:/.test(v) ? v : `https://${v}`)}" target="_blank" rel="noopener">${esc(v)}</a>` : esc(v)}</dd>`).join('')}
      <dt>Coords</dt><dd>${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}</dd></dl>
    <div class="official hidden" id="place-official"></div>
    <div class="actions more">
      <button class="btn" data-a="from" title="Use this place as the starting point">Route from here</button>
      ${cfg.mapillary ? '<button class="btn" data-a="sv">Street view</button>' : ''}
      <button class="btn" data-a="iso">Reachable area</button>
      <button class="btn" data-a="copy">Copy coords</button>
      ${p.osm ? `<a class="btn" href="https://www.openstreetmap.org/${{ N: 'node', W: 'way', R: 'relation' }[p.osm[0]] || "node"}/${encodeURIComponent(p.osm.slice(1))}" target="_blank" rel="noopener">OSM</a>` : ''}
    </div>
    <div class="near-row"><span>Nearby</span>${cfg.categories.slice(0, 6).map((c) => `<button class="chip" data-near="${c.id}">${esc(c.label)}</button>`).join('')}</div>
    <section class="reviews hidden" id="place-reviews"></section>`;
  box.classList.remove('hidden');
  for (const b of box.querySelectorAll('[data-near]')) b.onclick = () => {
    const c = cfg.categories.find((x) => x.id === b.dataset.near);
    stopBrowse();
    clearNearby();
    box.classList.add('hidden');
    q.value = '';
    syncClear();
    activeCategory = c;
    activeChip = [...$('#chips').children].find((x) => x.textContent === c.label) || null;
    activeChip?.classList.add('on');
    runNearby(c, [p.lon, p.lat], true); // the red pin stays, so it is clear what "nearby" is measured from
  };
  addCardClose(box);
  loadOfficialArea(p, box);
  const at = { lon: p.lon, lat: p.lat, label: p.name };
  box.querySelector('[data-a=to]').onclick = () => openDirections(null, at);
  box.querySelector('[data-a=from]').onclick = () => openDirections(at, null);
  box.querySelector('[data-a=go]').onclick = () => {
    // phones only let a page talk after a tap: say nothing now, so the directions can be spoken in a moment
    try { speechSynthesis?.speak(new SpeechSynthesisUtterance('')); } catch { /* voice is optional */ }
    state.autoNav = true; // start turn-by-turn as soon as the route is there
    openDirections(null, at);
  };
  box.querySelector('[data-a=iso]').onclick = () => isochrone(at);
  box.querySelector('[data-a=save]').onclick = (e) => {
    const on = toggleSaved(p);
    e.currentTarget.classList.toggle('saved', on);
    e.currentTarget.textContent = on ? '★ Saved' : '☆ Save';
    toast(on ? 'Saved on this device' : 'Removed from saved places');
  };
  box.querySelector('[data-a=copy]').onclick = () => copy(`${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`);
  box.querySelector('[data-a=share]').onclick = () => share(`${location.origin}/?#map=17/${p.lat.toFixed(5)}/${p.lon.toFixed(5)}`, p.name);
  const sv = box.querySelector('[data-a=sv]');
  if (sv) sv.onclick = () => openStreetView(p.lon, p.lat, /^\d{6,}$/.test(d.mapillary || '') ? d.mapillary : null);
  if (own) {
    if (own.notes) { const about = $('#place-about'); about.textContent = own.notes; about.classList.remove('hidden'); }
    if (staffMode) {
      const edit = el('button', { className: 'btn', textContent: '✎ Edit' });
      edit.onclick = () => placeForm(own);
      const del = el('button', { className: 'btn danger', textContent: 'Delete' });
      del.onclick = async () => {
        if (!window.confirm(`Delete "${own.name}" from WAVMAP? Its reviews are deleted too.`)) return;
        try {
          await api(`/api/places/${own.id}`, { method: 'DELETE' });
          toast('Place deleted');
          placeMarker?.remove();
          box.classList.add('hidden');
          q.value = '';
          await loadCustomPlaces();
        } catch (e) { toast(e.message, 4000); }
      };
      box.querySelector('.actions.more').append(edit, del);
    }
  }
  // A pin in the wrong spot: staff can drag it to the right one. Works for places from the map data
  // and for WAVHub's own places alike.
  currentPlace = p;
  if (canMovePin(p)) {
    const move = el('button', { className: 'btn', textContent: '📍 Move pin', title: 'Drag the pin to the correct spot' });
    move.onclick = () => movePin(p);
    box.querySelector('.actions.more').append(move);
    if (!own && p.pin_corrected) {
      box.querySelector('.addr').append(el('span', { className: 'fix-tag', textContent: ' · pin corrected by WAVHub' }));
      const reset = el('button', { className: 'btn', textContent: 'Reset pin', title: 'Go back to the position from the map data' });
      reset.onclick = () => resetPin(p);
      box.querySelector('.actions.more').append(reset);
    }
  }
  loadPlaceMedia(p);
  loadReviews(p);
}

// ---------------- move a place's pin (staff) ----------------
/** Saved and recent entries on this device keep their own copy of the position: keep them in step. */
function updateStoredPosition(p, lon, lat, corrected) {
  for (const list of ['saved', 'recent']) {
    const items = readList(list);
    let changed = false;
    for (const it of items) if (placeKey(it) === placeKey(p)) { it.lon = lon; it.lat = lat; it.pin_corrected = corrected; changed = true; }
    if (changed) save(list, JSON.stringify(items));
  }
}
let currentPlace = null; // the place whose card is open (used by "Move pin here" in the right-click menu)
const canMovePin = (p) => !!cfg.places && !!p && (!!p.ckey || /^[NWR]\d+$/.test(p.osm || ''));
const placeCardOpen = () => !!currentPlace && !$('#place').classList.contains('hidden') && $('#place').dataset.key === placeKey(currentPlace);

/** Stores a new position: in the place itself for a WAVHub place, as a correction for a map place. */
async function savePinPosition(p, lon, lat) {
  if (p.ckey) {
    const own = customPlaces.find((c) => c.key === p.ckey);
    if (!own) throw new Error('This place no longer exists');
    const r = await postJson(`/api/places/${own.id}`, { ...own, lon, lat }, 'PUT');
    await loadCustomPlaces();
    updateStoredPosition(p, r.place.lon, r.place.lat, false);
    return ownPlace(r.place);
  }
  await postJson(`/api/place-fixes/${p.osm}`, { lon, lat, old_lon: p.lon, old_lat: p.lat, name: p.name }, 'PUT');
  updateStoredPosition(p, lon, lat, true);
  return { ...p, lon, lat, pin_corrected: true };
}

/** Drag-to-move mode. `target` ([lon, lat]) starts with the pin already at that spot, ready to save. */
function movePin(p, target) {
  if (!staffMode) return staffUnlock(() => { showPlace(p); movePin(p, target); });
  endMovePin();
  let [lon, lat] = target || [p.lon, p.lat];
  placeMarker?.remove();
  placeMarker = new maplibregl.Marker({ element: pin('red'), draggable: true }).setLngLat([lon, lat]).addTo(map);
  // The controls float over the map and the panel gets out of the way: on a phone the panel would
  // otherwise sit on top of the very pin that has to be dragged.
  document.body.classList.add('moving-pin');
  map.easeTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 17), duration: 400 });
  const info = el('div', { className: 'move-note' });
  const saveBtn = el('button', { className: 'btn primary', textContent: 'Save position' });
  const cancel = el('button', { className: 'btn', textContent: 'Cancel' });
  const update = () => {
    const moved = Math.round(metersBetween([p.lon, p.lat], [lon, lat]));
    info.textContent = moved < 1 ? 'Drag the red pin to the correct spot, then save.' : `Moved ${moved} m. Drag to fine-tune, then save.`;
    saveBtn.disabled = moved < 1;
  };
  update();
  placeMarker.on('dragend', () => { ({ lng: lon, lat } = placeMarker.getLngLat()); update(); });
  cancel.onclick = () => { endMovePin(); showPlace(p); };
  saveBtn.onclick = async () => {
    saveBtn.disabled = true;
    try {
      const moved = await savePinPosition(p, lon, lat);
      endMovePin();
      toast('Pin moved. WAVMAP now uses this position.');
      showPlace(moved);
    } catch (e) { toast(e.message, 4000); saveBtn.disabled = false; }
  };
  document.body.append(el('div', { className: 'move-bar', id: 'move-bar' }, el('b', { textContent: `Move the pin of ${p.name}` }), info, el('div', { className: 'actions' }, saveBtn, cancel)));
}
function endMovePin() {
  $('#move-bar')?.remove();
  document.body.classList.remove('moving-pin');
}
async function resetPin(p) {
  if (!staffMode) return staffUnlock(() => showPlace(p));
  if (!window.confirm(`Put the pin of "${p.name}" back where the map data has it?`)) return;
  try {
    const r = await api(`/api/place-fixes/${p.osm}`, { method: 'DELETE' });
    const back = r.original || { lon: p.lon, lat: p.lat };
    updateStoredPosition(p, back.lon, back.lat, false);
    toast('Pin reset to the original position');
    showPlace({ ...p, lon: back.lon, lat: back.lat, pin_corrected: false });
  } catch (e) { toast(e.message, 4000); }
}

// ---------------- WAVHub's own places (added by staff) ----------------
let customPlaces = []; // every place this browser may see (staff-only ones only after unlocking)
let staffMode = false;
let placeCategories = [];
const ownPlace = (c) => ({ ckey: c.key, name: c.name, address: c.address || '', category: null, type: 'wavhub', lon: c.lon, lat: c.lat, osm: null, tag: '📍' });

async function loadCustomPlaces() {
  if (!cfg.places) return;
  try {
    // a browser we have not seen before: one tiny question settles which list it gets from now on
    if (saved('staff', null) === null) save('staff', (await api('/auth/staff').catch(() => ({}))).staff ? '1' : '0');
    if (saved('staff', '0') !== '1' && cfg.places.version) {
      customPlaces = (await api(`/places.json?v=${cfg.places.version}`)).places;
      staffMode = false;
      placeCategories = cfg.places.categories || [];
    } else {
      const r = await api('/api/places');
      customPlaces = r.places;
      staffMode = r.staff;
      placeCategories = r.categories;
      save('staff', r.staff ? '1' : '0'); // remembered so the next visit knows which list to ask for
    }
  } catch { return; }
  drawOwnPlaces();
  if (browsing) renderBrowse();
  ownChip();
  const link = $('#staff-link');
  link.classList.remove('hidden');
  link.textContent = staffMode ? 'Staff on · lock' : 'Staff';
  $('#import-link').classList.toggle('hidden', !staffMode);
}
// ---- browse the list of WAVHub's own places ----
let browsing = null; // { category, text, more } while the list is open
const isApprox = (c) => /APPROXIMATE position/.test(c.notes || '');
function drawOwnPlaces() {
  const list = browsing ? browseMatches() : customPlaces;
  setOverlay('custom', {
    type: 'FeatureCollection',
    // while browsing, the listed places show at every zoom (imported lists are otherwise hidden when zoomed out)
    features: list.map((c) => ({ type: 'Feature', properties: { key: c.key, name: c.name, staff: c.visibility === 'staff', bulk: !!c.ref && !browsing }, geometry: { type: 'Point', coordinates: [c.lon, c.lat] } })),
  });
}
function browseMatches() {
  const words = (browsing.text || '').toLowerCase().split(/\s+/).filter(Boolean);
  return customPlaces.filter((c) => {
    if (browsing.category === '~approx' ? !isApprox(c) : browsing.category && (c.category || 'Other') !== browsing.category) return false;
    if (!words.length) return true;
    const hay = `${c.name} ${c.address || ''} ${c.notes || ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
function renderBrowse() {
  const centre = map.getCenter();
  const matches = browseMatches().map((c) => ({ ...ownPlace(c), tag: c.visibility === 'staff' ? '🔒' : '📍', distance_m: centre.distanceTo(new maplibregl.LngLat(c.lon, c.lat)) }))
    .sort((a, b) => a.distance_m - b.distance_m);
  const shown = matches.slice(0, browsing.more);
  lastResults = shown;
  renderResults(shown);
  // filter row: category, words, and a button that fits the map to everything listed
  const counts = {};
  for (const c of customPlaces) counts[c.category || 'Other'] = (counts[c.category || 'Other'] || 0) + 1;
  const approx = customPlaces.filter(isApprox).length;
  const select = el('select', { className: 'browse-cat' });
  select.append(el('option', { value: '', textContent: `All places (${customPlaces.length.toLocaleString()})` }),
    ...Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => el('option', { value: k, textContent: `${k} (${n.toLocaleString()})` })));
  if (approx) select.append(el('option', { value: '~approx', textContent: `Approximate pins to fix (${approx.toLocaleString()})` }));
  select.value = browsing.category || '';
  select.onchange = () => { browsing.category = select.value; browsing.more = 60; drawOwnPlaces(); renderBrowse(); };
  const input = el('input', { type: 'search', className: 'browse-text', placeholder: 'Filter by name, city, store no…', value: browsing.text || '' });
  input.oninput = debounce(() => {
    browsing.text = input.value; browsing.more = 60; drawOwnPlaces(); renderBrowse();
    const again = resultsEl.querySelector('.browse-text'); again.focus(); again.setSelectionRange(again.value.length, again.value.length);
  }, 220);
  const fit = el('button', { className: 'link-btn', textContent: 'Show all on map' });
  fit.onclick = () => {
    if (!matches.length) return;
    const b = new maplibregl.LngLatBounds();
    matches.forEach((m) => b.extend([m.lon, m.lat]));
    map.fitBounds(b, { padding: innerWidth <= 640 ? 40 : { top: 60, bottom: 60, left: 430, right: 60 }, maxZoom: 15 });
  };
  const head = el('li', { className: 'browse-head' }, select, input,
    el('div', { className: 'browse-info' }, el('span', { textContent: `${matches.length.toLocaleString()} places, nearest to the middle of the map first` }), fit));
  resultsEl.prepend(head);
  if (!matches.length) resultsEl.append(el('li', { className: 'note', textContent: 'No place matches this filter.' }));
  if (matches.length > shown.length) {
    const more = el('li', { className: 'note browse-more', textContent: `Show more (${(matches.length - shown.length).toLocaleString()} left)` });
    more.onclick = () => { browsing.more += 100; renderBrowse(); };
    resultsEl.append(more);
  }
}
function startBrowse() {
  clearNearby();
  highlightArea(null);
  placeMarker?.remove();
  $('#place').classList.add('hidden');
  q.value = '';
  syncClear();
  browsing = { category: '', text: '', more: 60 };
  $('#own-chip')?.classList.add('on');
  showSearchView();
  drawOwnPlaces();
  renderBrowse();
}
function stopBrowse() {
  if (!browsing) return;
  browsing = null;
  $('#own-chip')?.classList.remove('on');
  drawOwnPlaces();
}
/** The first chip: opens the list of our own places (only there when there are any). */
function ownChip() {
  let chip = $('#own-chip');
  if (!customPlaces.length) { chip?.remove(); return; }
  if (!chip) {
    chip = el('button', { className: 'chip own-chip', id: 'own-chip' });
    chip.onclick = () => { if (browsing) { stopBrowse(); resultsEl.replaceChildren(); renderHome(); } else startBrowse(); };
    $('#chips').prepend(chip);
  }
  chip.textContent = `📍 WAVHub places (${customPlaces.length.toLocaleString()})`;
  chip.classList.toggle('on', !!browsing);
}
const placesReady = loadCustomPlaces();

/** Places of ours whose name, category or address contains every word of the query. */
function searchOwnPlaces(text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const c0 = map.getCenter();
  const far = (c) => (c.lon - c0.lng) ** 2 + (c.lat - c0.lat) ** 2;
  return customPlaces
    .filter((c) => { const hay = `${c.name} ${c.category || ''} ${c.address || ''}`.toLowerCase(); return words.every((w) => hay.includes(w)); })
    .sort((a, b) => far(a) - far(b))
    .slice(0, 5).map(ownPlace);
}

/** Asks for the staff passcode, then runs `next`. */
function staffUnlock(next) {
  if (!cfg.places.staffConfigured) return toast('Adding places is not switched on yet: the staff passcode has not been set on the server.', 5000);
  showSearchView();
  resultsEl.replaceChildren();
  const box = $('#place');
  box.dataset.key = 'staff-unlock';
  const input = el('input', { type: 'password', placeholder: 'Staff passcode', autocomplete: 'current-password' });
  const go = el('button', { className: 'btn primary', textContent: 'Unlock' });
  const cancel = el('button', { className: 'btn', textContent: 'Cancel' });
  const form = el('form', { className: 'place-form' },
    el('h2', { textContent: 'Staff mode' }),
    el('p', { className: 'review-note', textContent: 'Enter the WAVHub staff passcode to add and edit places and to see staff-only places. This browser stays unlocked for 30 days.' }),
    input, el('div', { className: 'actions' }, go, cancel));
  form.onsubmit = async (e) => {
    e.preventDefault();
    go.disabled = true;
    try {
      await postJson('/auth/staff', { passcode: input.value });
      save('staff', '1');
      await loadCustomPlaces();
      toast('Staff mode unlocked');
      box.classList.add('hidden');
      next?.();
    } catch (err) { toast(err.message, 4000); go.disabled = false; input.select(); }
  };
  cancel.onclick = (e) => { e.preventDefault(); box.classList.add('hidden'); };
  box.replaceChildren(form);
  box.classList.remove('hidden');
  input.focus();
}
$('#staff-link').onclick = async (e) => {
  e.preventDefault();
  if (!staffMode) return staffUnlock();
  await postJson('/auth/staff/logout').catch(() => {});
  await loadCustomPlaces();
  $('#place').classList.add('hidden');
  toast('Staff mode locked. Staff-only places are hidden again.');
};

// ---- import a list of places from a CSV file (staff) ----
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
  return rows.filter((r) => r.some((c) => c.trim()));
}
const IMPORT_COLS = { ref: ['ref', 'id', 'code', 'store_no'], name: ['name', 'place', 'branch'], category: ['category', 'type'], address: ['address'], phone: ['phone', 'contact', 'tel'],
  website: ['website', 'url'], hours: ['hours', 'opening_hours'], notes: ['notes', 'remarks'], lat: ['lat', 'latitude'], lon: ['lon', 'lng', 'long', 'longitude'], visibility: ['visibility'] };
$('#import-link').onclick = (e) => { e.preventDefault(); if (!staffMode) return staffUnlock(); $('#import-file').value = ''; $('#import-file').click(); };
$('#import-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const table = parseCsv((await file.text()).replace(/^\uFEFF/, ''));
  const head = (table.shift() || []).map((h) => h.trim().toLowerCase());
  const at = Object.fromEntries(Object.entries(IMPORT_COLS).map(([k, names]) => [k, head.findIndex((h) => names.includes(h))]));
  showSearchView();
  resultsEl.replaceChildren();
  const box = $('#place');
  box.dataset.key = 'import';
  box.classList.remove('hidden');
  const say = (html) => { box.innerHTML = html; addCardClose(box); };
  if (at.name < 0 || at.lat < 0 || at.lon < 0) {
    return say(`<div class="cat"><span class="own-tag">Import places</span></div><h2>This file cannot be imported</h2>
      <p class="about">The first row must name the columns. Needed: <b>name</b>, <b>lat</b>, <b>lon</b>. Optional: ref, category, address, phone, website, hours, notes, visibility (public or staff).</p>`);
  }
  const places = table.map((r) => Object.fromEntries(Object.entries(at).filter(([, i]) => i >= 0).map(([k, i]) => [k, (r[i] || '').trim()])));
  const staffOnly = places.filter((p) => p.visibility === 'staff').length;
  say(`<div class="cat"><span class="own-tag">Import places</span></div><h2>${esc(file.name)}</h2>
    <dl><dt>Places</dt><dd>${places.length.toLocaleString()}</dd><dt>Public</dt><dd>${(places.length - staffOnly).toLocaleString()}</dd><dt>Staff only</dt><dd>${staffOnly.toLocaleString()}</dd></dl>
    <p class="about">${at.ref >= 0 ? 'Places already imported from this list (same <b>ref</b>) are updated, not added twice; their pins stay where they are.' : 'This file has no <b>ref</b> column, so importing it twice would add every place twice.'}</p>
    <div class="actions"><button class="btn primary" data-a="go">Import ${places.length.toLocaleString()} places</button><button class="btn" data-a="cancel">Cancel</button></div>
    <p class="about hidden" id="import-progress"></p>`);
  box.querySelector('[data-a=cancel]').onclick = () => box.classList.add('hidden');
  box.querySelector('[data-a=go]').onclick = async (ev) => {
    ev.currentTarget.disabled = true;
    const progress = $('#import-progress');
    progress.classList.remove('hidden');
    const total = { added: 0, updated: 0, rejected: [] };
    try {
      for (let i = 0; i < places.length; i += 250) {
        progress.textContent = `Importing… ${Math.min(i + 250, places.length).toLocaleString()} of ${places.length.toLocaleString()}`;
        const r = await postJson('/api/places/import', { places: places.slice(i, i + 250) });
        total.added += r.added; total.updated += r.updated;
        total.rejected.push(...r.rejected.map((x) => ({ ...x, row: x.row + i + 2 })));
      }
    } catch (err) {
      progress.textContent = `Stopped: ${err.message}. ${total.added} added and ${total.updated} updated before that; importing the file again is safe when it has a ref column.`;
      await loadCustomPlaces();
      return;
    }
    await loadCustomPlaces();
    say(`<div class="cat"><span class="own-tag">Import places</span></div><h2>Import finished</h2>
      <dl><dt>Added</dt><dd>${total.added.toLocaleString()}</dd><dt>Updated</dt><dd>${total.updated.toLocaleString()}</dd><dt>Not imported</dt><dd>${total.rejected.length}</dd></dl>
      ${total.rejected.length ? `<details class="area-kids" open><summary>Rows that were not imported</summary><ul>${total.rejected.slice(0, 50).map((x) => `<li>Row ${x.row}: ${esc(x.name || '(no name)')}<span>${esc(x.reason)}</span></li>`).join('')}</ul></details>` : ''}
      <p class="about">Imported places show on the map from zoom 11. Staff-only ones are purple.</p>`);
  };
};

/** The add / edit form. `existing` is one of customPlaces, or {lon, lat} for a new place. */
async function placeForm(existing) {
  if (!staffMode) return staffUnlock(() => placeForm(existing));
  const isNew = !existing.id;
  showSearchView();
  resultsEl.replaceChildren();
  clearNearby();
  let { lon, lat } = existing;
  placeMarker?.remove();
  placeMarker = new maplibregl.Marker({ element: pin('red'), draggable: true }).setLngLat([lon, lat]).addTo(map);
  if (map.getZoom() < 16) map.flyTo({ center: [lon, lat], zoom: 17 });

  const field = (label, node) => el('label', { className: 'pf' }, el('span', { textContent: label }), node);
  const name = el('input', { value: existing.name || '', maxLength: 120, required: true, placeholder: 'e.g. WAVHub Makati Office' });
  const category = el('select', {}, el('option', { value: '', textContent: '— choose —' }), ...placeCategories.map((c) => el('option', { value: c, textContent: c, selected: existing.category === c })));
  const address = el('input', { value: existing.address || '', maxLength: 300, placeholder: 'Street, barangay, city' });
  const phone = el('input', { value: existing.phone || '', maxLength: 60, inputMode: 'tel' });
  const website = el('input', { value: existing.website || '', maxLength: 300, placeholder: 'https://' });
  const hours = el('input', { value: existing.hours || '', maxLength: 200, placeholder: 'e.g. Mon–Fri 9:00–18:00' });
  const notes = el('textarea', { value: existing.notes || '', maxLength: 1000, rows: 3, placeholder: 'Anything staff should know' });
  const vis = (value, text, hint) => {
    const input = el('input', { type: 'radio', name: 'pf-vis', value, checked: (existing.visibility || 'public') === value });
    return el('label', { className: 'pf-radio' }, input, el('span', {}, el('b', { textContent: text }), el('small', { textContent: hint })));
  };
  const coords = el('div', { className: 'review-note' });
  const showCoords = () => { coords.textContent = `Location: ${lat.toFixed(6)}, ${lon.toFixed(6)} — drag the red pin to adjust.`; };
  showCoords();
  placeMarker.on('dragend', () => { ({ lng: lon, lat } = placeMarker.getLngLat()); showCoords(); });

  const save = el('button', { className: 'btn primary', textContent: isNew ? 'Add place' : 'Save changes' });
  const cancel = el('button', { className: 'btn', textContent: 'Cancel', type: 'button' });
  const form = el('form', { className: 'place-form' },
    el('h2', { textContent: isNew ? 'Add a WAVHub place' : `Edit ${existing.name}` }),
    field('Name', name), field('Type', category), field('Address', address), field('Phone', phone),
    field('Website', website), field('Hours', hours), field('Notes', notes),
    el('div', { className: 'pf' }, el('span', { textContent: 'Who can see it' }),
      vis('public', 'Everyone', 'Shown on the map and in search for all visitors'),
      vis('staff', 'Staff only', 'Only after unlocking with the staff passcode')),
    coords, el('div', { className: 'actions' }, save, cancel));
  const box = $('#place');
  box.dataset.key = 'place-form';
  box.replaceChildren(form);
  box.classList.remove('hidden');
  name.focus();

  // a new place starts with the address of where the pin was dropped
  if (isNew) {
    api(`/api/reverse?lon=${lon}&lat=${lat}`).then((r) => {
      if (!address.value && box.dataset.key === 'place-form') address.value = [r.street || (r.type === 'street' ? r.name : ''), r.barangay, r.city, r.province].filter(Boolean).join(', ');
    }).catch(() => {});
  }
  cancel.onclick = () => { placeMarker?.remove(); box.classList.add('hidden'); if (!isNew) showPlace(ownPlace(existing)); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    const body = {
      name: name.value, category: category.value, address: address.value, phone: phone.value, website: website.value,
      hours: hours.value, notes: notes.value, lon, lat, visibility: form.querySelector('input[name=pf-vis]:checked').value,
    };
    try {
      const r = await postJson(isNew ? '/api/places' : `/api/places/${existing.id}`, body, isNew ? 'POST' : 'PUT');
      await loadCustomPlaces();
      toast(isNew ? 'Place added' : 'Place updated');
      showPlace(ownPlace(r.place));
    } catch (err) { toast(err.message, 4000); save.disabled = false; }
  };
}
map.on('click', 'custom-pt', (e) => {
  const c = customPlaces.find((x) => x.key === e.features[0].properties.key);
  if (c && !state.measuring && $('#view-route').classList.contains('hidden')) showPlace(ownPlace(c));
});
map.on('mouseenter', 'custom-pt', () => { if (!state.measuring) map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'custom-pt', () => { if (!state.measuring) map.getCanvas().style.cursor = ''; });

// ---------------- reviews and ratings ----------------
// Anyone can read them. Writing needs a Google sign-in; the server keeps only the name and photo.
let me = null; // { name, picture } when signed in
const meReady = cfg.reviews && saved('me', '0') === '1' ? api('/auth/me').then((r) => { me = r.user; if (!me) save('me', '0'); }).catch(() => {}) : Promise.resolve();
const stars = (n) => '★★★★★'.slice(0, Math.round(n)) + '☆☆☆☆☆'.slice(0, 5 - Math.round(n));
const ratingText = (s) => (s?.count ? `${s.average.toFixed(1)} ★ (${s.count})` : '');
const postJson = (url, body, method = 'POST') => api(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

let gsiLoading = null;
/** Draws Google's own sign-in button into `holder`; `done` runs after a successful sign-in. */
function googleButton(holder, done) {
  gsiLoading ||= new Promise((resolve, reject) => {
    const s = el('script', { src: 'https://accounts.google.com/gsi/client', async: true });
    s.onload = resolve;
    s.onerror = () => { gsiLoading = null; reject(new Error('Could not load Google sign-in')); };
    document.head.append(s);
  });
  gsiLoading.then(() => {
    window.google.accounts.id.initialize({
      client_id: cfg.reviews.googleClientId,
      callback: async ({ credential }) => {
        try { me = (await postJson('/auth/google', { credential })).user; save('me', '1'); done(); } catch (e) { toast(e.message, 4000); }
      },
    });
    window.google.accounts.id.renderButton(holder, { theme: state.theme === 'dark' || state.theme === 'satellite' ? 'filled_black' : 'outline', size: 'large', text: 'signin_with', shape: 'pill' });
  }).catch((e) => { holder.textContent = e.message; });
}

async function loadReviews(p) {
  if (!cfg.reviews) return;
  const key = placeKey(p);
  const box = $('#place');
  let data;
  try {
    await meReady;
    data = await api(`/api/reviews?place=${encodeURIComponent(key)}`);
  } catch { return; }
  if (box.dataset.key !== key || box.classList.contains('hidden')) return; // the user moved on
  const line = $('#place-rating');
  line.textContent = data.summary.count ? `${stars(data.summary.average)} ${data.summary.average.toFixed(1)} · ${data.summary.count} review${data.summary.count > 1 ? 's' : ''}` : '';
  line.classList.toggle('hidden', !data.summary.count);

  const sec = $('#place-reviews');
  sec.classList.remove('hidden');
  const mine = data.reviews.find((r) => r.mine);
  const canPost = !!cfg.reviews.googleClientId || cfg.reviews.devLogin;
  const form = el('div', { className: 'review-form' });
  const reload = () => loadReviews(p);

  if (me) {
    let rating = mine?.rating || 0;
    const picker = el('div', { className: 'star-picker', role: 'radiogroup', ariaLabel: 'Your rating' });
    const paint = () => [...picker.children].forEach((b, i) => { b.textContent = i < rating ? '★' : '☆'; b.classList.toggle('on', i < rating); });
    for (let i = 1; i <= 5; i++) {
      const b = el('button', { type: 'button', title: `${i} star${i > 1 ? 's' : ''}`, ariaLabel: `${i} star${i > 1 ? 's' : ''}` });
      b.onclick = () => { rating = i; paint(); };
      picker.append(b);
    }
    paint();
    const text = el('textarea', { maxLength: 1000, rows: 3, placeholder: 'Share your experience (optional)', value: mine?.text || '' });
    const post = el('button', { className: 'btn primary', textContent: mine ? 'Update review' : 'Post review' });
    post.onclick = async () => {
      if (!rating) return toast('Choose a star rating first');
      post.disabled = true;
      try {
        await postJson('/api/reviews', { place: key, name: p.name, lon: p.lon, lat: p.lat, rating, text: text.value });
        toast(mine ? 'Review updated' : 'Thanks for your review!');
        reload();
      } catch (e) { toast(e.message, 4000); post.disabled = false; }
    };
    const row = el('div', { className: 'review-actions' }, post);
    if (mine) {
      const del = el('button', { className: 'btn', textContent: 'Delete' });
      del.onclick = async () => {
        try { await api(`/api/reviews/${mine.id}`, { method: 'DELETE' }); toast('Review deleted'); reload(); } catch (e) { toast(e.message); }
      };
      row.append(del);
    }
    const out = el('button', { className: 'link-btn', textContent: 'Sign out' });
    out.onclick = async () => { await postJson('/auth/logout').catch(() => {}); me = null; save('me', '0'); reload(); };
    form.append(
      el('div', { className: 'review-who' }, `${mine ? 'Your review' : 'Rate this place'} · signed in as ${me.name} `, out),
      picker, text, row,
      el('div', { className: 'review-note', textContent: 'Your Google name and photo are shown with your review.' }),
    );
  } else if (canPost) {
    const open = el('button', { className: 'btn', textContent: '✎ Write a review' });
    open.onclick = () => {
      const holder = el('div', { className: 'gsi-holder' });
      form.replaceChildren(el('div', { className: 'review-note', textContent: 'Sign in to rate and review. Only your Google name and photo are used.' }), holder);
      if (cfg.reviews.googleClientId) googleButton(holder, reload);
      if (cfg.reviews.devLogin) {
        const dev = el('button', { className: 'btn', textContent: 'Test sign-in (local only)' });
        dev.onclick = async () => { me = (await postJson('/auth/dev', { name: 'Test User' })).user; save('me', '1'); reload(); };
        holder.append(dev);
      }
    };
    form.append(open);
  }

  const list = el('div', { className: 'review-list' }, ...data.reviews.map((r) => {
    const avatar = r.user.picture
      ? el('img', { className: 'avatar', src: r.user.picture, alt: '', referrerPolicy: 'no-referrer' })
      : el('span', { className: 'avatar', textContent: (r.user.name || '?')[0].toUpperCase() });
    const when = new Date(r.created_at).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
    const head = el('div', { className: 'review-head' }, avatar,
      el('div', {}, el('b', { textContent: r.user.name }), el('span', { className: 'review-meta', textContent: `${stars(r.rating)} · ${when}${r.edited ? ' · edited' : ''}` })));
    const item = el('div', { className: 'review' }, head);
    if (r.text) item.append(el('p', { textContent: r.text }));
    if (me && !r.mine) {
      const rep = el('button', { className: 'link-btn review-report', textContent: 'Report' });
      rep.onclick = async () => {
        const reason = window.prompt('What is wrong with this review? (optional)');
        if (reason === null) return;
        try { await postJson(`/api/reviews/${r.id}/report`, { reason }); toast('Thanks. We will take a look.'); rep.remove(); } catch (e) { toast(e.message); }
      };
      item.append(rep);
    }
    return item;
  }));
  sec.replaceChildren(
    el('h3', { textContent: data.summary.count ? `Reviews (${data.summary.count})` : 'Reviews' }),
    form,
    data.reviews.length ? list : el('div', { className: 'review-note', textContent: canPost ? 'No reviews yet. Be the first.' : 'No reviews yet.' }),
  );
}

/** Adds "4.5 ★ (12)" to search results that have reviews. */
async function decorateRatings(list, target) {
  if (!cfg.reviews) return;
  const keyed = list.map((r, i) => ({ i, key: !r.header && !r.route && !r.coords && r.lat != null ? placeKey(r) : null })).filter((x) => x.key);
  if (!keyed.length) return;
  try {
    const sums = await api(`/api/reviews/summary?places=${keyed.map((x) => encodeURIComponent(x.key)).join(';')}`);
    for (const { i, key } of keyed) {
      const li = target.children[i];
      if (sums[key] && li && !li.querySelector('.r')) li.querySelector('.s')?.prepend(el('span', { className: 'r', textContent: `${ratingText(sums[key])} · ` }));
    }
  } catch { /* ratings are a nice-to-have */ }
}

// ---------------- place photo and description ----------------
// From the place's Wikipedia / Wikidata / Wikimedia Commons links in OpenStreetMap. Most small shops
// have none; landmarks, churches, malls, schools and government buildings often do.
const commonsImage = (file) => `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file.replaceAll(' ', '_'))}?width=640`;
const commonsPage = (file) => `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replaceAll(' ', '_'))}`;
async function loadPlaceMedia(p) {
  const d = p.details || {};
  if (!d.wikipedia && !d.wikidata && !d.wikimedia_commons && !d.image) return;
  const key = placeKey(p);
  let img = null, source = null, text = null, article = null;
  const getJson = (url) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const wiki = /^([a-z-]{2,12}):(.+)$/.exec(d.wikipedia || '');
  if (wiki) {
    const s = await getJson(`https://${wiki[1]}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(wiki[2].replaceAll(' ', '_'))}`);
    if (s) { img = s.thumbnail?.source || null; text = s.extract || null; article = s.content_urls?.desktop?.page || null; source = article; }
  }
  if (!img && /^File:.+/i.test(d.wikimedia_commons || '')) {
    const file = d.wikimedia_commons.slice(5);
    img = commonsImage(file); source = commonsPage(file);
  }
  if (!img && /^Q\d+$/.test(d.wikidata || '')) {
    const j = await getJson(`https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=${d.wikidata}&property=P18&format=json&origin=*`);
    const file = j?.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
    if (file) { img = commonsImage(file); source = commonsPage(file); }
  }
  if (!img && /^https:\/\/[^\s"'<>]+\.(jpe?g|png|webp)$/i.test(d.image || '')) { img = d.image; source = d.image; }

  const box = $('#place');
  if (box.dataset.key !== key || box.classList.contains('hidden')) return; // the user moved on to another place
  if (img) {
    const image = el('img', { src: img, alt: `Photo of ${p.name}`, referrerPolicy: 'no-referrer' });
    const media = $('#place-media');
    image.onerror = () => media.replaceChildren();
    const credit = el('a', { className: 'credit', href: source, target: '_blank', rel: 'noopener', textContent: /wikipedia|wikimedia/.test(source) ? 'Photo: Wikimedia Commons' : 'Photo source' });
    media.replaceChildren(image, credit);
  }
  if (text) {
    const about = $('#place-about');
    about.textContent = text.length > 260 ? `${text.slice(0, 257).replace(/\s+\S*$/, '')}… ` : `${text} `;
    if (article) about.append(el('a', { href: article, target: '_blank', rel: 'noopener', textContent: 'Wikipedia' }));
    about.classList.remove('hidden');
  }
}

// ---------------- street view (Mapillary street-level photos) ----------------
let streetView = null; // { viewer, marker }
async function nearestStreetImage(lon, lat) {
  for (const d of [0.0006, 0.002, 0.006]) { // ~65 m, ~220 m, ~660 m
    const url = `https://graph.mapillary.com/images?access_token=${encodeURIComponent(cfg.mapillary)}&fields=id,geometry&bbox=${lon - d},${lat - d},${lon + d},${lat + d}&limit=50`;
    const j = await fetch(url).then((r) => r.json());
    if (j.error) throw new Error(j.error.message || 'Mapillary error');
    const best = (j.data || [])
      .filter((i) => i.geometry?.coordinates)
      .map((i) => ({ id: i.id, m: metersBetween([lon, lat], i.geometry.coordinates) }))
      .sort((a, b) => a.m - b.m)[0];
    if (best) return best.id;
  }
  return null;
}
async function openStreetView(lon, lat, imageId) {
  if (!cfg.mapillary) return;
  try {
    const id = imageId || await nearestStreetImage(lon, lat);
    if (!id) return toast('No street-level photos near this spot yet.', 3500);
    $('#sv').classList.remove('hidden');
    $('#sv-info').textContent = 'Loading street view…';
    if (!streetView) {
      if (!$('#mly-css')) document.head.append(el('link', { id: 'mly-css', rel: 'stylesheet', href: '/vendor/mapillary/mapillary.css' }));
      const { Viewer } = await import('/vendor/mapillary/mapillary.module.js');
      const viewer = new Viewer({ accessToken: cfg.mapillary, container: 'sv-view', imageId: String(id), component: { cover: false } });
      const marker = new maplibregl.Marker({ element: el('div', { className: 'wavhub-sv-dot' }) }).setLngLat([lon, lat]).addTo(map);
      viewer.on('image', (e) => {
        const at = e.image?.lngLat;
        if (!at) return;
        marker.setLngLat([at.lng, at.lat]);
        if (!map.getBounds().contains([at.lng, at.lat])) map.easeTo({ center: [at.lng, at.lat] });
        const when = e.image.capturedAt ? new Date(e.image.capturedAt).toLocaleDateString([], { year: 'numeric', month: 'short' }) : '';
        $('#sv-info').textContent = `Street-level photo${when ? ` · ${when}` : ''} · © Mapillary contributors`;
      });
      streetView = { viewer, marker };
    } else {
      streetView.marker.setLngLat([lon, lat]).addTo(map);
      streetView.viewer.resize();
      await streetView.viewer.moveTo(String(id));
    }
    state.svOpen = true;
    applyStreetCoverage();
  } catch (e) {
    $('#sv').classList.add('hidden');
    toast(`Street view could not load: ${e.message}`, 4000);
  }
}
function closeStreetView() {
  $('#sv').classList.add('hidden');
  streetView?.marker.remove();
  state.svOpen = false;
  applyStreetCoverage();
}
$('#sv-close').onclick = $('#sv-x').onclick = closeStreetView;

/** Green lines where street-level photos exist; shown while street view is open or when switched on. */
function applyStreetCoverage() {
  if (map.getLayer('sv-seq')) map.removeLayer('sv-seq');
  if (map.getSource('mly')) map.removeSource('mly');
  if (!cfg.mapillary || !(state.svCoverage || state.svOpen)) return;
  map.addSource('mly', {
    // maxzoom 13: the z14 tiles also carry every single photo point (about 2 MB each in Makati)
    type: 'vector', minzoom: 6, maxzoom: 13, attribution: '© <a href="https://www.mapillary.com/">Mapillary</a>',
    tiles: [`https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}?access_token=${encodeURIComponent(cfg.mapillary)}`],
  });
  const firstLabel = firstLabelLayer();
  map.addLayer({ id: 'sv-seq', type: 'line', source: 'mly', 'source-layer': 'sequence', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#05cb63', 'line-opacity': 0.6, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1, 14, 2, 18, 4] } }, firstLabel);
}
map.on('style.load', applyStreetCoverage);
map.on('click', 'sv-seq', (e) => openStreetView(e.lngLat.lng, e.lngLat.lat));
map.on('mouseenter', 'sv-seq', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'sv-seq', () => { map.getCanvas().style.cursor = ''; });

// ---------------- nearby categories ----------------
let activeChip = null;
let activeCategory = null; // the category object of the chip that is on
let nearbyCenter = null; // where the last category search was centred
function clearNearby() {
  setOverlay('nearby', { type: 'FeatureCollection', features: [] });
  activeChip?.classList.remove('on');
  activeChip = null;
  activeCategory = null;
  $('#search-area').classList.add('hidden');
}
/** Category search around a point. fit=false keeps the user's view (used by "Search this area"). */
async function runNearby(c, center, fit) {
  const radius = map.getZoom() >= 14 ? 2000 : map.getZoom() >= 12 ? 6000 : 15000;
  $('#search-area').classList.add('hidden');
  try {
    const { results } = await api(`/api/nearby?category=${c.id}&lon=${center[0]}&lat=${center[1]}&radius=${radius}&limit=30`);
    nearbyCenter = center;
    setOverlay('nearby', { type: 'FeatureCollection', features: results.map((r) => ({ type: 'Feature', properties: { name: r.name, id: r.id }, geometry: { type: 'Point', coordinates: [r.lon, r.lat] } })) });
    lastResults = results;
    renderResults(results);
    if (!results.length) resultsEl.replaceChildren(el('li', { className: 'note', textContent: `No ${c.label.toLowerCase()} found here. Move or zoom the map and search this area again.` }));
    else if (fit && results.length > 1) {
      const b2 = new maplibregl.LngLatBounds();
      results.forEach((r) => b2.extend([r.lon, r.lat]));
      nearbyCenter = b2.getCenter().toArray(); // the view is about to move here; don't count that as the user panning away
      map.fitBounds(b2, { padding: 80, maxZoom: 16 });
    }
  } catch (e) { toast(e.message); }
}
$('#chips').replaceChildren(...cfg.categories.map((c) => {
  const b = el('button', { className: 'chip', textContent: c.label });
  b.onclick = () => {
    if (activeChip === b) { clearNearby(); resultsEl.replaceChildren(); return; }
    stopBrowse();
    clearNearby();
    $('#place').classList.add('hidden');
    activeChip = b;
    activeCategory = c;
    b.classList.add('on');
    runNearby(c, map.getZoom() >= 11 ? map.getCenter().toArray() : userPos || map.getCenter().toArray(), true);
  };
  return b;
}));
// after the user pans away from the last category search, offer to search where they are looking now
map.on('moveend', () => {
  if (!activeCategory || !nearbyCenter) return;
  const moved = map.getCenter().distanceTo(new maplibregl.LngLat(...nearbyCenter));
  const span = map.getBounds().getNorthEast().distanceTo(map.getBounds().getSouthWest());
  $('#search-area').classList.toggle('hidden', moved < span * 0.25);
});
$('#search-area').onclick = () => activeCategory && runNearby(activeCategory, map.getCenter().toArray(), false);
map.on('click', 'nearby-pt', (e) => {
  const r = lastResults.find((x) => x.id === e.features[0].properties.id);
  if (r) showPlace(r);
});
map.on('mouseenter', 'nearby-pt', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'nearby-pt', () => { map.getCanvas().style.cursor = ''; });
map.on('mouseenter', 'poi-label', () => { if (!state.measuring) map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'poi-label', () => { if (!state.measuring) map.getCanvas().style.cursor = ''; });

// ---------------- directions ----------------
// The time of the trip by each way of travelling, shown on the mode chips (like "🚗 12 min · 🚶 48 min").
// The other modes are asked once per trip, after the chosen mode's route is on screen.
let modeTimesFor = '';
const DRIVING = ['car', 'motorcycle', 'truck', 'bus', 'tricycle']; // modes that sit in the same traffic
const TRAFFIC_MODES = ['car', 'motorcycle', 'truck', 'bus']; // modes the traffic provider can be asked about
/** How much longer driving takes right now than at normal speeds (1 = no traffic data, or not a driving mode). */
function trafficFactor(mode = state.mode) {
  if (!DRIVING.includes(mode)) return 1;
  const eta = state.trafficEta;
  const base = eta && modeSeconds[eta.mode];
  if (base) return (state.lastFactor = Math.min(6, Math.max(0.8, eta.duration_s / base)));
  return state.nav ? state.lastFactor || 1 : 1; // rerouting while driving: the last known factor until the new one arrives
}
const modeSeconds = {}; // time at normal speeds per mode, for the trip on screen
function paintModeTimes() {
  for (const chip of document.querySelectorAll('.mode')) {
    const sec = modeSeconds[chip.dataset.mode];
    chip.querySelector('small').textContent = sec ? fmtTime(sec * trafficFactor(chip.dataset.mode)) : '';
  }
}
const setModeTime = (mode, seconds) => { modeSeconds[mode] = seconds || 0; paintModeTimes(); };
function clearModeTimes() { modeTimesFor = ''; for (const m of Object.keys(modeSeconds)) delete modeSeconds[m]; paintModeTimes(); }
async function loadModeTimes(pts, options) {
  const key = JSON.stringify([pts.map((p) => [p.lon.toFixed(5), p.lat.toFixed(5)]), options]);
  if (key === modeTimesFor) return;
  clearModeTimes();
  modeTimesFor = key;
  await Promise.all(cfg.modes.filter((m) => m !== state.mode).map(async (m) => {
    try {
      const res = await api('/api/route', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ points: pts.map((p) => [p.lon, p.lat]), mode: m, alternates: 0, ...options }) });
      if (modeTimesFor === key) setModeTime(m, res.routes[0]?.duration_s);
    } catch { /* no route by this mode (e.g. walking across the sea): the chip just shows no time */ }
  }));
}
const MODE_LABELS = { car: '🚗 Car', motorcycle: '🏍️ Motor', tricycle: '🛺 Tricycle', bike: '🚲 Bike', walk: '🚶 Walk', truck: '🚚 Truck', bus: '🚌 Bus' };
$('#modes').replaceChildren(...cfg.modes.map((m) => {
  const b = el('button', { className: `mode${m === state.mode ? ' on' : ''}` }, el('span', { textContent: MODE_LABELS[m] || m }), el('small'));
  b.dataset.mode = m;
  b.onclick = () => {
    state.mode = m; save('mode', m);
    document.querySelectorAll('.mode').forEach((x) => x.classList.toggle('on', x === b));
    computeRoute();
  };
  return b;
}));

function openDirections(from, to) {
  if (!cfg.routing) toast('Directions are not enabled on this server yet (routing service offline).', 3500);
  $('#view-search').classList.add('hidden');
  $('#view-route').classList.remove('hidden');
  if (!to) state.autoNav = false;
  hoverPin(null);
  const me = () => (userPos ? { lon: userPos[0], lat: userPos[1], label: 'My location' } : null);
  if (from || to) {
    // Opened from a place: a fresh trip. "Directions" = from where I am to the place;
    // "Start here" = from the place to a destination still to be chosen. An older trip is not mixed in.
    state.stops = from ? [from, null] : [me(), to];
    if (to && !state.stops[0]) locateStart();
  } else if (!state.stops[0] && userPos) state.stops[0] = me();
  renderStops();
  computeRoute();
  // on a desktop, put the cursor in the box that still needs an answer (on a phone that would pop the keyboard over the map)
  const empty = state.stops.findIndex((s) => !s);
  if (empty >= 0 && innerWidth > 640) $('#stops').querySelectorAll('input')[empty]?.focus();
}
/** "Directions" with no known position yet: ask the device once and use it as the start. */
function locateStart() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition((pos) => {
    userPos = [pos.coords.longitude, pos.coords.latitude];
    if ($('#view-route').classList.contains('hidden') || state.stops[0]) return; // the user moved on or chose a start meanwhile
    state.stops[0] = { lon: userPos[0], lat: userPos[1], label: 'My location' };
    renderStops();
    computeRoute();
  }, (err) => {
    state.autoNav = false;
    toast(err.code === 1 ? 'Allow location access for this site, or choose a starting point.' : 'Could not find your location. Choose a starting point.', 4500);
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}
$('#btn-directions').onclick = () => openDirections();
$('#route-back').onclick = () => {
  state.autoNav = false;
  state.stops = [null, null];
  $('#stop-results').replaceChildren();
  renderStops();
  computeRoute();
  $('#view-route').classList.add('hidden');
  $('#view-search').classList.remove('hidden');
};
$('#route-share').onclick = () => {
  const pts = state.stops.filter(Boolean);
  if (pts.length < 2) return;
  const link = new URL(location.origin);
  link.searchParams.set('dir', pts.map((p) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(';'));
  link.searchParams.set('mode', state.mode);
  share(link.toString(), `Route to ${pts[pts.length - 1].label || 'destination'}`);
};
{
  const dir = (params.get('dir') || '').split(';').map((p) => p.split(',').map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90);
  if (dir.length >= 2 && dir.length <= 10) {
    if (cfg.modes.includes(params.get('mode'))) state.mode = params.get('mode');
    map.once('load', async () => {
      state.stops = await Promise.all(dir.map(async ([lon, lat]) => ({ lon, lat, label: await labelFor(lon, lat) })));
      document.querySelectorAll('.mode').forEach((x, i) => x.classList.toggle('on', cfg.modes[i] === state.mode));
      openDirections();
    });
  }
}
$('#add-stop').onclick = () => { if (state.stops.length < 10) { state.stops.splice(state.stops.length - 1, 0, null); renderStops(); } };
$('#swap').onclick = () => { state.stops.reverse(); renderStops(); computeRoute(); };
$('#avoid-tolls').onchange = $('#avoid-ferries').onchange = $('#avoid-highways').onchange = () => computeRoute();
// Keep the first and last stop, reorder the ones in between for the shortest trip
$('#optimize').onclick = async () => {
  const pts = state.stops.filter(Boolean);
  if (pts.length < 4 || state.stops.some((s) => !s)) return;
  try {
    const res = await api('/api/optimize', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ points: pts.map((p) => [p.lon, p.lat]), mode: state.mode }),
    });
    const before = state.stops.map((s) => s.label).join('|');
    state.stops = res.order.map((i) => pts[i]);
    toast(state.stops.map((s) => s.label).join('|') === before ? 'Stops are already in the best order' : 'Stops reordered for the shortest trip', 3000);
    renderStops();
    computeRoute();
  } catch (e) { toast(`Could not optimize: ${e.message}`, 3500); }
};

/** Drag a stop row up or down (mouse or finger); dropping it changes the order of the trip. */
function dragStop(e, from, row) {
  e.preventDefault();
  const grip = e.currentTarget;
  const rows = [...$('#stops').children];
  const rects = rows.map((r) => r.getBoundingClientRect());
  const startY = e.clientY;
  let to = from;
  grip.setPointerCapture(e.pointerId);
  row.classList.add('dragging');
  const move = (ev) => {
    row.style.transform = `translateY(${ev.clientY - startY}px)`;
    // the new position = how many of the other rows have their middle above the finger
    to = rects.reduce((n, b, k) => n + (k !== from && ev.clientY > b.top + b.height / 2 ? 1 : 0), 0);
    // the rows in between slide out of the way, so it is clear where the stop will land
    rows.forEach((r, k) => {
      if (k === from) return;
      const shift = from < to && k > from && k <= to ? -rects[from].height - 6 : from > to && k >= to && k < from ? rects[from].height + 6 : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const end = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', end);
    grip.removeEventListener('pointercancel', end);
    if (to !== from) { const [stop] = state.stops.splice(from, 1); state.stops.splice(to, 0, stop); }
    renderStops();
    if (to !== from) computeRoute();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
}
function renderStops() {
  const box = $('#stops');
  const stopResults = $('#stop-results');
  box.replaceChildren(...state.stops.map((s, i) => {
    const input = el('input', {
      type: 'search', value: s?.label || '', autocomplete: 'off',
      placeholder: i === 0 ? 'Start – search or click the map' : i === state.stops.length - 1 ? 'Destination' : `Stop ${i}`,
    });
    const mine = { name: 'My location', mine: true, tag: '📍', address: 'Use where you are now' };
    const quickStops = () => {
      const savedList = readList('saved').filter((s) => Number.isFinite(s.lon)).slice(0, 4).map((s) => ({ ...s, tag: '★' }));
      const recent = readList('recent').filter((s) => Number.isFinite(s.lon) && !savedList.some((x) => placeKey(x) === placeKey(s))).slice(0, 4).map((s) => ({ ...s, tag: '🕘' }));
      return [mine, ...savedList, ...recent];
    };
    const setStop = (lon, lat, label) => {
      state.stops[i] = { lon, lat, label };
      stopResults.replaceChildren();
      renderStops();
      computeRoute();
    };
    const pick = (r) => {
      if (!r.mine) return setStop(r.lon, r.lat, r.name);
      if (userPos) return setStop(userPos[0], userPos[1], 'My location');
      if (!navigator.geolocation) return toast('This device cannot share its location');
      toast('Finding your location…');
      navigator.geolocation.getCurrentPosition(
        (pos) => { userPos = [pos.coords.longitude, pos.coords.latitude]; setStop(userPos[0], userPos[1], 'My location'); },
        () => toast('Could not get your location. Allow location access and try again.', 4000),
        { enableHighAccuracy: true, timeout: 10000 },
      );
    };
    const doSearch = debounce(async () => {
      const text = input.value.trim();
      const c = parseCoords(text);
      if (c) return renderResults([{ name: `${c.lat.toFixed(6)}, ${c.lon.toFixed(6)}`, lon: c.lon, lat: c.lat, address: 'Use these coordinates' }], stopResults, pick);
      if (text.length < 2) return renderResults(quickStops(), stopResults, pick);
      const { results } = await api(`/api/search?q=${encodeURIComponent(text)}&limit=6${focusParams()}`).catch(() => ({ results: [] }));
      if (input.value.trim() !== text) return;
      const opts = [...searchOwnPlaces(text), ...results];
      if ('my location'.startsWith(text.toLowerCase())) opts.unshift(mine);
      renderResults(opts, stopResults, pick);
      if (!opts.length) stopResults.replaceChildren(el('li', { className: 'note', textContent: 'No results. Try another name, or click the map.' }));
    }, 180);
    input.addEventListener('input', doSearch);
    input.addEventListener('focus', () => { state.pickIndex = i; if (!input.value.trim()) renderResults(quickStops(), stopResults, pick); else input.select(); });
    const row = el('div', { className: 'stop' }, el('i', { className: 'dot' }), input);
    if (state.stops.length > 2 && i > 0 && i < state.stops.length - 1) {
      const rm = el('button', { className: 'icon-btn', textContent: '✕', title: 'Remove stop' });
      rm.onclick = () => { state.stops.splice(i, 1); renderStops(); computeRoute(); };
      row.append(rm);
    }
    const grip = el('button', { className: 'grip', textContent: '≡', title: 'Drag to change the order' });
    grip.setAttribute('aria-label', 'Drag to change the order');
    grip.addEventListener('pointerdown', (e) => dragStop(e, i, row));
    row.append(grip);
    return row;
  }));
  stopMarkers.splice(0).forEach((m) => m.remove());
  state.stops.forEach((s, i) => {
    if (!s) return;
    const last = i === state.stops.length - 1;
    const m = new maplibregl.Marker({ element: pin(last ? 'red' : i === 0 ? '' : 'gray', last ? '' : i === 0 ? 'A' : String(i)), draggable: true })
      .setLngLat([s.lon, s.lat]).addTo(map);
    m.on('dragend', async () => {
      const { lng, lat } = m.getLngLat();
      state.stops[i] = { lon: lng, lat, label: await labelFor(lng, lat) };
      renderStops();
      computeRoute();
    });
    stopMarkers.push(m);
  });
}

async function labelFor(lon, lat) {
  try {
    const r = await api(`/api/reverse?lon=${lon}&lat=${lat}`);
    return r.name || r.address;
  } catch { return `${lat.toFixed(5)}, ${lon.toFixed(5)}`; }
}

async function computeRoute() {
  const pts = state.stops.filter(Boolean);
  setOverlay('route', { type: 'FeatureCollection', features: [] });
  $('#routes').replaceChildren();
  $('#steps').replaceChildren();
  state.routes = [];
  state.trafficEta = null;
  state.trafficAsked = '';
  if (!state.nav) state.lastFactor = 1;
  $('#nav-start').classList.add('hidden');
  $('#route-share').classList.add('hidden');
  $('#optimize').classList.toggle('hidden', !(cfg.routing && pts.length >= 4 && state.stops.every(Boolean)));
  if (pts.length < 2 || state.stops.some((s) => !s)) {
    clearModeTimes();
    setTrafficAuto(false);
    const missing = state.stops.findIndex((s) => !s);
    const what = missing === 0 ? 'a starting point' : missing === state.stops.length - 1 ? 'a destination' : `stop ${missing}`;
    $('#routes').replaceChildren(el('div', { className: 'note route-hint', textContent: `Choose ${what}: type in the box above${missing === 0 ? ', pick “My location”,' : ''} or tap the place on the map.` }));
    return;
  }
  if (!cfg.routing) {
    $('#routes').replaceChildren(el('div', { className: 'note', textContent: 'Routing service is not running on this server. Ask the admin to deploy the routing service (see README).' }));
    return;
  }
  $('#routes').replaceChildren(el('div', { className: 'note', textContent: 'Finding the best route…' }));
  try {
    const res = await api('/api/route', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        points: pts.map((p) => [p.lon, p.lat]), mode: state.mode, alternates: 2,
        avoid_tolls: $('#avoid-tolls').checked, avoid_ferries: $('#avoid-ferries').checked,
        avoid_highways: $('#avoid-highways').checked,
      }),
    });
    state.routes = res.routes;
    state.activeRoute = 0;
    drawRoutes(true);
    if (state.autoNav) { state.autoNav = false; if (state.routes.length) startNav(); }
    const options = { avoid_tolls: $('#avoid-tolls').checked, avoid_ferries: $('#avoid-ferries').checked, avoid_highways: $('#avoid-highways').checked };
    loadModeTimes(pts, options).then(() => setModeTime(state.mode, state.routes[0]?.duration_s));
    setModeTime(state.mode, res.routes[0]?.duration_s);
    loadTrafficEta(pts);
    setTrafficAuto(!!state.nav && DRIVING.includes(state.mode));
  } catch (e) {
    state.autoNav = false;
    $('#routes').replaceChildren(el('div', { className: 'note', textContent: `No route found: ${e.message}` }));
  }
}

/** "With traffic now: 1 h 10 min · 23 min slower than usual" for the trip on screen (driving modes only). */
async function loadTrafficEta(pts) {
  state.trafficEta = null;
  if (!cfg.traffic?.eta) return;
  const etaMode = TRAFFIC_MODES.includes(state.mode) ? state.mode : 'car';
  const asked = `${etaMode}|${pts.map((p) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(';')}`;
  state.trafficAsked = asked;
  try {
    const eta = await api(`/api/traffic/eta?mode=${etaMode}&points=${asked.split('|')[1]}`);
    if (state.trafficAsked !== asked) return; // the trip changed meanwhile
    state.trafficEta = eta;
    drawRoutes(false); // the cards, the mode chips and the navigation bar now show the time with traffic
    paintModeTimes();
    if (state.nav) { state.nav.factor = null; renderNav(state.nav.toNext ?? null); }
  } catch { /* no traffic data right now: the normal times stay */ }
}
function showTrafficEta() {
  $('#routes').querySelector('.traffic-eta')?.remove();
  const eta = state.trafficEta;
  if (!eta || !state.routes.length || !DRIVING.includes(state.mode)) return;
  const slow = Math.round(eta.delay_s / 60);
  const level = slow >= 15 ? 'heavy' : slow >= 5 ? 'some' : 'clear';
  const box = el('div', { className: `traffic-eta ${level}` });
  box.innerHTML = `<b>🚦 ${slow >= 15 ? 'Heavy traffic' : slow >= 5 ? 'Some traffic' : 'Traffic is light'}${slow >= 2 ? `: ${fmtTime(eta.delay_s)} slower than usual` : ''}</b><span>Times below include live traffic · ${esc(eta.provider)}</span>`;
  $('#routes').prepend(box);
}
function viaRoad(r) {
  const km = {};
  for (const s of r.steps || []) {
    if (!s.street) continue;
    // "via EDSA", not "via 1": a road is known by its name; a bare route number only when there is no name
    const parts = s.street.split('/').map((p) => p.trim()).filter(Boolean);
    const name = parts.find((p) => /[a-z]{3}/i.test(p) && !/^[A-Z]{1,3} ?[0-9]+$/.test(p)) || parts[0];
    km[name] = (km[name] || 0) + (s.distance_km || 0);
  }
  const top = Object.entries(km).sort((a, b) => b[1] - a[1])[0];
  return top && top[1] > 0.3 ? top[0] : '';
}
// Valhalla manoeuvre type -> arrow
const TURN_ICONS = { 1: '●', 2: '●', 3: '●', 4: '🏁', 5: '🏁', 6: '🏁', 7: '↑', 8: '↑', 9: '↗', 10: '→', 11: '↘', 12: '↩', 13: '↩', 14: '↙', 15: '←', 16: '↖', 17: '↑', 18: '↗', 19: '↖', 20: '↗', 21: '↖', 22: '↑', 23: '↗', 24: '↖', 25: '⤴', 26: '⟳', 27: '⟳', 28: '⛴', 29: '⛴' };
function drawRoutes(fit) {
  const { routes, activeRoute } = state;
  setOverlay('route', {
    type: 'FeatureCollection',
    features: routes.map((r, i) => ({ type: 'Feature', properties: { active: i === activeRoute, i }, geometry: r.geometry }))
      .sort((a, b) => Number(a.properties.active) - Number(b.properties.active)),
  });
  $('#routes').replaceChildren(...routes.map((r, i) => {
    const b = el('button', { className: `route-card${i === activeRoute ? ' on' : ''}` });
    const via = viaRoad(r);
    const secs = r.duration_s * trafficFactor();
    b.innerHTML = `<div class="big">${fmtTime(secs)}${via ? `<span class="via">via ${esc(via)}</span>` : ''}</div><div class="sub">${fmtKm(r.distance_km)} · arrive ${fmtClock(secs)}${r.has_toll ? ' · toll' : ''}${r.has_ferry ? ' · ferry' : ''}${i ? ' · alternative' : ' · fastest'}</div>`;
    b.onclick = () => { state.activeRoute = i; drawRoutes(false); };
    return b;
  }));
  showTrafficEta();
  const r = routes[activeRoute];
  $('#nav-start').classList.toggle('hidden', !r);
  $('#route-share').classList.toggle('hidden', !r);
  $('#steps').replaceChildren(...(r?.steps || []).map((s) => {
    const li = el('li');
    li.innerHTML = `<i class="turn">${TURN_ICONS[s.type] || '↑'}</i><div>${esc(s.instruction)}${s.distance_km ? `<span>${fmtKm(s.distance_km)} · ${fmtTime(s.duration_s)}</span>` : ''}</div>`;
    li.onclick = () => s.location && map.flyTo({ center: s.location, zoom: 17 });
    return li;
  }));
  if (fit && r) {
    const b = new maplibregl.LngLatBounds();
    r.geometry.coordinates.forEach((c) => b.extend(c));
    const phone = innerWidth <= 640;
    const sheet = phone ? Math.min($('#panel').getBoundingClientRect().height, innerHeight * 0.62) : 0;
    map.fitBounds(b, { padding: phone ? { top: 70, bottom: Math.round(sheet) + 24, left: 36, right: 64 } : { top: 60, bottom: 60, left: 420, right: 60 } });
  }
}
map.on('click', 'route-alt', (e) => { state.activeRoute = e.features[0].properties.i; drawRoutes(false); });

// ---------------- turn-by-turn navigation ----------------
// Follows the phone's GPS along the active route: shows and speaks the next manoeuvre, counts down
// the distance, and asks the routing service for a new route when the driver leaves the old one.
const metersBetween = (a, b) => new maplibregl.LngLat(a[0], a[1]).distanceTo(new maplibregl.LngLat(b[0], b[1]));
function metersToSegment(p, a, b) {
  const k = Math.cos((p[1] * Math.PI) / 180) * 111320;
  const ax = (a[0] - p[0]) * k, ay = (a[1] - p[1]) * 111320;
  const dx = (b[0] - a[0]) * k, dy = (b[1] - a[1]) * 111320;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
function metersToRoute(p, coords) {
  let best = Infinity;
  for (let i = 1; i < coords.length; i++) best = Math.min(best, metersToSegment(p, coords[i - 1], coords[i]));
  return best;
}
function bearingTo(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r);
  const x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
function speak(text) {
  const nav = state.nav;
  if (!nav || nav.muted || !text || !('speechSynthesis' in window)) return;
  if (nav.lastSaid && nav.lastSaid.text === text && Date.now() - nav.lastSaid.at < 30000) return;
  nav.lastSaid = { text, at: Date.now() };
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    speechSynthesis.speak(u);
  } catch { /* voice is optional */ }
}
const spokenDistance = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} kilometers` : `${Math.round(m / 50) * 50 || 50} meters`);

function startNav({ simulate = false } = {}) {
  const route = state.routes[state.activeRoute];
  if (!route?.steps?.length) return toast('Get directions first, then start navigation.');
  if (!simulate && !navigator.geolocation) return toast('This device does not share its location, so navigation cannot start.', 4000);
  stopNav();
  const nav = state.nav = { route, idx: 0, announced: new Set(), offRoute: 0, rerouting: false, follow: true, muted: saved('navMuted', '0') === '1', watch: null, marker: null, wake: null, pos: null };
  document.body.classList.add('navigating');
  setTrafficAuto(DRIVING.includes(state.mode));
  nav.trafficTimer = setInterval(refreshNavTraffic, 4 * 60 * 1000);
  for (const id of ['custom-pt', 'custom-label']) if (map.getLayer(id)) map.setFilter(id, ['!', ['get', 'bulk']]);
  $('#nav').classList.remove('hidden');
  $('#nav-mute').textContent = nav.muted ? '🔇' : '🔊';
  $('#layers').classList.add('hidden');
  navigator.wakeLock?.request('screen').then((w) => { if (state.nav === nav) nav.wake = w; else w.release(); }).catch(() => {});
  renderNav(null);
  speak(route.steps[0].verbal || route.steps[0].instruction);
  if (!simulate) {
    nav.watch = navigator.geolocation.watchPosition(
      (p) => onNavPosition(p.coords.longitude, p.coords.latitude, p.coords.heading, p.coords.accuracy),
      (err) => toast(err.code === 1 ? 'Allow location access to use navigation.' : 'Waiting for GPS signal…', 4000),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );
  }
}

function stopNav() {
  const nav = state.nav;
  if (!nav) return;
  if (nav.watch != null) navigator.geolocation.clearWatch(nav.watch);
  clearInterval(nav.trafficTimer);
  setTrafficAuto(false);
  nav.marker?.remove();
  nav.wake?.release().catch(() => {});
  try { speechSynthesis?.cancel(); } catch { /* ignore */ }
  state.nav = null;
  document.body.classList.remove('navigating');
  for (const id of ['custom-pt', 'custom-label']) if (map.getLayer(id)) map.setFilter(id, null);
  $('#nav').classList.add('hidden');
  map.easeTo({ pitch: state.buildings3d ? 45 : 0, bearing: 0, duration: 600 });
}

/** Distance and time left from the current position to the end of the route. */
function navRemainingRaw(nav, toNext) {
  const { steps } = nav.route;
  let km = toNext / 1000;
  let s = 0;
  const cur = steps[nav.idx];
  if (cur?.distance_km) s += cur.duration_s * Math.min(1, toNext / (cur.distance_km * 1000));
  for (let i = nav.idx + 1; i < steps.length; i++) { km += steps[i].distance_km; s += steps[i].duration_s; }
  return { km, s };
}
function navRemaining(nav, toNext) {
  const raw = navRemainingRaw(nav, toNext);
  return { km: raw.km, s: raw.s * (nav.factor || trafficFactor()) };
}
/** While driving: every few minutes ask how long the rest of the way takes in the traffic of that moment. */
async function refreshNavTraffic() {
  const nav = state.nav;
  if (!nav || !nav.pos || nav.rerouting || !cfg.traffic?.eta || !DRIVING.includes(state.mode)) return;
  const dest = state.stops[state.stops.length - 1];
  const base = navRemainingRaw(nav, nav.toNext || 0).s;
  if (!dest || base < 180) return; // nearly there: nothing left to correct
  try {
    const mode = TRAFFIC_MODES.includes(state.mode) ? state.mode : 'car';
    const eta = await api(`/api/traffic/eta?mode=${mode}&points=${nav.pos[0].toFixed(5)},${nav.pos[1].toFixed(5)};${dest.lon.toFixed(5)},${dest.lat.toFixed(5)}`);
    if (state.nav !== nav) return;
    nav.factor = Math.min(6, Math.max(0.8, eta.duration_s / base));
    renderNav(nav.toNext ?? null);
  } catch { /* keep the last estimate */ }
}

function renderNav(toNext) {
  const nav = state.nav;
  if (!nav) return;
  const { steps } = nav.route;
  const next = steps[nav.idx + 1];
  if (nav.rerouting) {
    $('#nav-dist').textContent = '';
    $('#nav-instr').textContent = 'Finding a new route…';
    return;
  }
  $('#nav-dist').textContent = next && toNext != null ? fmtKm(toNext / 1000) : '';
  $('#nav-instr').textContent = next ? next.instruction : steps[nav.idx].instruction;
  if (toNext != null) {
    const left = navRemaining(nav, next ? toNext : 0);
    $('#nav-remaining').textContent = `${fmtTime(left.s)} · ${fmtKm(left.km)} · arrive ${fmtClock(left.s)}`;
  } else {
    const total = nav.route.duration_s * trafficFactor();
    $('#nav-remaining').textContent = `${fmtTime(total)} · ${fmtKm(nav.route.distance_km)} · arrive ${fmtClock(total)}`;
  }
}

async function onNavPosition(lon, lat, heading, accuracy = 10) {
  const nav = state.nav;
  if (!nav || nav.rerouting) return;
  const pos = nav.pos = [lon, lat];
  const { steps } = nav.route;

  // passed a manoeuvre point? (look a few steps ahead so a missed GPS fix does not strand us)
  const reach = Math.max(25, Math.min(accuracy || 0, 60));
  for (let j = Math.min(steps.length - 1, nav.idx + 3); j > nav.idx; j--) {
    if (steps[j].location && metersBetween(pos, steps[j].location) <= reach) {
      nav.idx = j;
      if (j < steps.length - 1) speak(steps[j].verbal || steps[j].instruction);
      break;
    }
  }

  const next = steps[nav.idx + 1];
  if (!next) { // the last step is "you have arrived"
    if (nav.arrived) return;
    nav.arrived = true;
    renderNav(0);
    speak(steps[nav.idx].verbal || 'You have arrived at your destination.');
    toast('You have arrived', 4000);
    setTimeout(() => { if (state.nav === nav) stopNav(); }, 2500);
    return;
  }
  const toNext = metersBetween(pos, next.location);

  // early warning before each turn
  const warnAt = toNext > 1500 ? null : toNext <= 250 ? 250 : toNext <= 600 && steps[nav.idx].distance_km > 1 ? 600 : null;
  if (warnAt && !nav.announced.has(`${nav.idx + 1}:${warnAt}`) && toNext > reach + 15) {
    nav.announced.add(`${nav.idx + 1}:${warnAt}`);
    speak(`In ${spokenDistance(toNext)}, ${next.instruction.charAt(0).toLowerCase()}${next.instruction.slice(1)}`);
  }

  // left the route? after three fixes in a row more than 60 m away, ask for a new route from here
  const limit = Math.max(60, accuracy || 0);
  const away = metersToRoute(pos, nav.route.geometry.coordinates);
  if (nav.slack == null) nav.slack = away > limit ? away + 40 : 0; // first fix on this route: how far from the road we start
  else if (away <= limit) nav.slack = 0; // on the route now: the normal rule applies from here on
  nav.offRoute = away > Math.max(limit, nav.slack) ? nav.offRoute + 1 : 0;
  // ...and never ask for a new route more often than every 15 seconds
  if (nav.offRoute >= 3 && Date.now() - (nav.reroutedAt || 0) > 15000) {
    nav.rerouting = true;
    renderNav(null);
    speak('Rerouting');
    state.stops[0] = { lon, lat, label: 'My location' };
    renderStops();
    await computeRoute();
    if (state.nav !== nav) return;
    const fresh = state.routes[0];
    nav.rerouting = false;
    nav.offRoute = 0;
    nav.slack = null; // measured again on the next fix, for the new route
    nav.reroutedAt = Date.now();
    if (fresh) { nav.route = fresh; nav.idx = 0; nav.announced.clear(); speak(fresh.steps[0].verbal || fresh.steps[0].instruction); }
    renderNav(null);
    return;
  }

  // the driver's own marker and a camera that follows it, looking down the road
  if (!nav.marker) nav.marker = new maplibregl.Marker({ element: el('div', { className: 'wavhub-nav-dot' }) }).setLngLat(pos).addTo(map);
  else nav.marker.setLngLat(pos);
  if (nav.follow) {
    map.easeTo({
      center: pos, zoom: Math.max(map.getZoom(), 16.5), pitch: 55, duration: 900,
      bearing: Number.isFinite(heading) && heading !== null ? heading : bearingTo(pos, next.location),
    });
  }
  nav.toNext = toNext;
  renderNav(toNext);
}

$('#nav-start').onclick = () => startNav();
$('#nav-stop').onclick = stopNav;
$('#nav-recenter').onclick = () => { if (state.nav) { state.nav.follow = true; if (state.nav.pos) map.easeTo({ center: state.nav.pos, zoom: 17, pitch: 55 }); } };
$('#nav-mute').onclick = () => {
  if (!state.nav) return;
  state.nav.muted = !state.nav.muted;
  save('navMuted', state.nav.muted ? '1' : '0');
  $('#nav-mute').textContent = state.nav.muted ? '🔇' : '🔊';
  if (state.nav.muted) { try { speechSynthesis?.cancel(); } catch { /* ignore */ } }
};
// dragging the map during navigation stops the camera from snapping back until "Re-centre"
map.on('dragstart', () => { if (state.nav) state.nav.follow = false; });
// lets a GPS trace be replayed without moving (used for testing): __wavhubNav.start(), __wavhubNav.feed(lon, lat)
window.__wavhubMap = map; // for debugging from the browser console
window.__wavhubNav = { start: () => startNav({ simulate: true }), feed: onNavPosition, stop: stopNav, get state() { return state.nav; } };

// ---------------- isochrone ----------------
async function isochrone(at) {
  if (!cfg.routing) return toast('Reachable-area needs the routing service.', 3000);
  try {
    const mins = state.mode === 'walk' ? '5,10,15' : '10,20,30';
    const data = await api(`/api/isochrone?lon=${at.lon}&lat=${at.lat}&mode=${state.mode}&minutes=${mins}`);
    setOverlay('iso', data);
    toast(`${MODE_LABELS[state.mode] || state.mode}: area reachable in ${mins.replaceAll(',', ' / ')} minutes`, 4000);
    const b = new maplibregl.LngLatBounds();
    data.features.forEach((f) => f.geometry.coordinates.flat(2).length && f.geometry.coordinates.forEach((ring) => ring.forEach((c) => (Array.isArray(c[0]) ? c.forEach((cc) => b.extend(cc)) : b.extend(c)))));
    if (!b.isEmpty()) map.fitBounds(b, { padding: 60 });
  } catch (e) { toast(e.message); }
}

// ---------------- context menu (right click / long press) ----------------
const ctx = $('#ctx');
function openCtx(e) {
  const { lng, lat } = e.lngLat;
  const at = { lon: lng, lat, label: `${lat.toFixed(5)}, ${lng.toFixed(5)}` };
  ctx.innerHTML = `<div class="coords">${lat.toFixed(6)}, ${lng.toFixed(6)}</div>`;
  const item = (label, fn) => {
    const b = el('button', { textContent: label });
    b.onclick = () => { ctx.classList.add('hidden'); fn(); };
    ctx.append(b);
  };
  item("What's here?", async () => {
    try { showPlace(await api(`/api/reverse?lon=${lng}&lat=${lat}`)); } catch (err) { toast(err.message); }
  });
  item('Directions from here', async () => openDirections({ ...at, label: await labelFor(lng, lat) }, null));
  item('Directions to here', async () => openDirections(null, { ...at, label: await labelFor(lng, lat) }));
  item('Reachable area from here', () => isochrone(at));
  // with a place card open: move that place's pin to the spot that was right-clicked
  if (placeCardOpen() && canMovePin(currentPlace)) {
    const p = currentPlace;
    item(`Move the pin of “${p.name.length > 22 ? `${p.name.slice(0, 21)}…` : p.name}” here`, () => movePin(p, [lng, lat]));
  }
  if (cfg.places) item('Add a WAVHub place here', () => placeForm({ lon: lng, lat }));
  if (cfg.areas) item('Which barangay is this? (PSGC)', () => areaAt(lng, lat));
  if (cfg.transit) item('Jeep & bus routes here', () => showRoutesAt(lng, lat));
  if (cfg.mapillary) item('Street view here', () => openStreetView(lng, lat));
  item('Measure distance from here', () => { startMeasure(); addMeasurePoint([lng, lat]); });
  item('Copy coordinates', () => copy(`${lat.toFixed(6)}, ${lng.toFixed(6)}`));
  item('Clear map', () => {
    placeMarker?.remove(); clearNearby();
    setOverlay('iso', { type: 'FeatureCollection', features: [] });
  });
  const { x, y } = e.point;
  // show it first so its real size is known, then keep the whole menu inside the window
  ctx.classList.remove('hidden');
  ctx.style.left = `${Math.max(8, Math.min(x, innerWidth - ctx.offsetWidth - 8))}px`;
  ctx.style.top = `${Math.max(8, Math.min(y, innerHeight - ctx.offsetHeight - 8))}px`;
}
map.on('contextmenu', openCtx);
let pressTimer;
map.on('touchstart', (e) => { if (e.originalEvent.touches.length === 1) pressTimer = setTimeout(() => openCtx(e), 550); });
map.on('touchend', () => clearTimeout(pressTimer));
map.on('touchmove', () => clearTimeout(pressTimer));
map.on('movestart', () => ctx.classList.add('hidden'));

// plain click: set a directions stop when the directions panel is open, otherwise inspect POIs
map.on('click', async (e) => {
  ctx.classList.add('hidden');
  if (state.measuring) return addMeasurePoint(e.lngLat.toArray());
  // a click on a street-view coverage line opens the photo viewer (handled above), nothing else
  if (map.getLayer('sv-seq') && map.queryRenderedFeatures(e.point, { layers: ['sv-seq'] }).length) return;
  // one of our own places was clicked (handled by its own layer handler)
  if (map.getLayer('custom-pt') && map.queryRenderedFeatures(e.point, { layers: ['custom-pt'] }).length) return;
  // likewise a click on the jeepney / bus network lists the routes there (handled above)
  if (map.getLayer('pt-line') && $('#view-route').classList.contains('hidden') && map.queryRenderedFeatures(e.point, { layers: ['pt-line'] }).length) return;
  if (!$('#view-route').classList.contains('hidden')) {
    const i = state.stops.findIndex((s) => !s);
    if (i === -1) return;
    state.stops[i] = { lon: e.lngLat.lng, lat: e.lngLat.lat, label: await labelFor(e.lngLat.lng, e.lngLat.lat) };
    renderStops();
    computeRoute();
    return;
  }
  const f = map.queryRenderedFeatures(e.point, { layers: ['poi-label', 'poi-dot'].filter((l) => map.getLayer(l)) })[0];
  if (f) {
    try {
      const r = await api(`/api/reverse?lon=${e.lngLat.lng}&lat=${e.lngLat.lat}`);
      const name = f.properties['name:en'] || f.properties.name;
      showPlace(r.name === name ? r : { ...r, name, category: `poi=${f.properties.subclass || f.properties.class}`, lon: e.lngLat.lng, lat: e.lngLat.lat, osm: null });
    } catch { /* ignore */ }
    return;
  }
  // With a mouse: a click on an empty spot shows what is there (address, barangay, coordinates).
  // On a touch screen that would fire on every stray tap, so there it stays a long-press.
  if (!canHover || state.svOpen || state.nav || document.body.classList.contains('moving-pin') || activeCategory || browsing) return;
  const busy = ['nearby-pt', 'area-hl-fill-barangay', 'sv-seq'].filter((l) => map.getLayer(l));
  if (busy.length && map.queryRenderedFeatures(e.point, { layers: busy }).length) return;
  showCoords({ lat: e.lngLat.lat, lon: e.lngLat.lng }, true);
});

// ---------------- measure ----------------
function startMeasure() {
  state.measuring = true;
  state.measurePts = [];
  $('#btn-measure').classList.add('on');
  $('#measure-box').classList.remove('hidden');
  $('#measure-text').textContent = 'Click the map to measure';
  map.getCanvas().style.cursor = 'crosshair';
  setOverlay('measure', { type: 'FeatureCollection', features: [] });
}
function stopMeasure() {
  state.measuring = false;
  $('#btn-measure').classList.remove('on');
  $('#measure-box').classList.add('hidden');
  map.getCanvas().style.cursor = '';
  setOverlay('measure', { type: 'FeatureCollection', features: [] });
}
function addMeasurePoint(p) {
  state.measurePts.push(p);
  const pts = state.measurePts;
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += new maplibregl.LngLat(...pts[i - 1]).distanceTo(new maplibregl.LngLat(...pts[i]));
  setOverlay('measure', {
    type: 'FeatureCollection',
    features: [
      ...(pts.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } }] : []),
      ...pts.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } })),
    ],
  });
  $('#measure-text').textContent = pts.length > 1 ? `Distance: ${fmtKm(m / 1000)}` : 'Click the next point';
}
$('#btn-measure').onclick = () => (state.measuring ? stopMeasure() : startMeasure());
$('#measure-done').onclick = stopMeasure;
$('#measure-clear').onclick = startMeasure;

// ---------------- layers popover ----------------
const THEME_SWATCH = { light: 'linear-gradient(135deg,#f6f4ef 50%,#a9d3f0 50%)', dark: 'linear-gradient(135deg,#14171c 50%,#0f2a40 50%)', streets: 'linear-gradient(135deg,#f2efe9 50%,#fcd277 50%)', satellite: 'linear-gradient(135deg,#2f4a2a 50%,#1d3b55 50%)' };
function renderThemes() {
  $('#theme-list').replaceChildren(...Object.keys(THEME_SWATCH).map((t) => {
    const b = el('button', { className: `theme${t === state.theme ? ' on' : ''}` }, el('i', { style: `background:${THEME_SWATCH[t]}` }), t[0].toUpperCase() + t.slice(1));
    b.onclick = () => { state.theme = t; setStyle(); };
    return b;
  }));
}
renderThemes();
$('#btn-layers').onclick = () => $('#layers').classList.toggle('hidden');
$('#opt-3d').checked = state.buildings3d;
$('#opt-3d').onchange = (e) => {
  state.buildings3d = e.target.checked;
  setStyle();
  map.easeTo({ pitch: state.buildings3d ? 50 : 0 });
};
$('#opt-lang').value = state.lang;
$('#opt-lang').onchange = (e) => { state.lang = e.target.value; setStyle(); };
for (const key of ['transit', 'biking']) {
  $(`#opt-${key}`).checked = state[key];
  $(`#opt-${key}`).onchange = (e) => {
    state[key] = e.target.checked;
    save(key, state[key] ? '1' : '0');
    applyThematic();
  };
}
if (cfg.areas) {
  $('#opt-areas-row').classList.remove('hidden');
  $('#opt-areas').checked = state.boundaries;
  $('#opt-areas').onchange = (e) => {
    state.boundaries = e.target.checked;
    save('boundaries', state.boundaries ? '1' : '0');
    applyAreas();
    if (state.boundaries && map.getZoom() < 12) toast('Zoom in to see barangay boundaries.', 3500);
  };
}
if (cfg.transit) {
  $('#opt-routes-row').classList.remove('hidden');
  $('#opt-routes').checked = state.routesOn;
  const counts = cfg.transit.counts || {};
  $('#pt-legend').replaceChildren(...Object.keys(PT_COLORS).filter((k) => counts[k]).map((k) => {
    const s = el('span', { title: `${counts[k]} routes` });
    s.append(el('i', { style: `background:${PT_COLORS[k]}` }), PT_LABELS[k]);
    return s;
  }));
  $('#opt-routes').onchange = (e) => {
    state.routesOn = e.target.checked;
    save('ptRoutes', state.routesOn ? '1' : '0');
    applyRoutes();
    if (state.routesOn) toast('Click any coloured line to see the routes that pass there.', 4500);
    else clearRoute();
  };
  // a shared link to one route: /?route=<id>
  if (/^\d+$/.test(params.get('route') || '')) map.once('load', () => showRoute(params.get('route')));
}
if (cfg.terrain) {
  $('#opt-terrain-row').classList.remove('hidden');
  $('#opt-terrain').checked = state.terrain;
  $('#opt-terrain').onchange = (e) => {
    state.terrain = e.target.checked;
    save('terrain', state.terrain ? '1' : '0');
    applyTerrain();
    if (state.terrain && map.getPitch() < 20) {
      map.easeTo({ pitch: 55, duration: 900 });
      toast('Terrain on. Drag with the right mouse button (or two fingers) to tilt and rotate.', 4500);
    } else if (!state.terrain && !state.buildings3d) map.easeTo({ pitch: 0, duration: 600 });
  };
}
if (cfg.mapillary) {
  $('#opt-sv-row').classList.remove('hidden');
  $('#opt-sv').checked = state.svCoverage;
  $('#opt-sv').onchange = (e) => {
    state.svCoverage = e.target.checked;
    save('svCoverage', state.svCoverage ? '1' : '0');
    applyStreetCoverage();
    if (state.svCoverage) toast('Green lines have street-level photos. Click one to look around.', 4500);
  };
}
if (cfg.traffic) {
  $('#opt-traffic-row').classList.remove('hidden');
  $('#opt-traffic').checked = state.traffic;
  $('#opt-traffic').onchange = (e) => {
    state.traffic = e.target.checked;
    applyTraffic();
  };
}

// ---------------- share / copy ----------------
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast(text, 5000); }
}
async function share(url, title = cfg.brand) {
  if (navigator.share) { try { await navigator.share({ title, url }); return; } catch { /* cancelled */ } }
  copy(url);
}
$('#btn-share').onclick = () => share(location.href);
$('#panel-toggle').onclick = () => {
  const c = $('#panel').classList.toggle('collapsed');
  $('#panel-toggle').textContent = c ? '▴' : '▾';
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { ctx.classList.add('hidden'); $('#layers').classList.add('hidden'); if (state.measuring) stopMeasure(); }
  if (e.key === '/' && document.activeElement !== q) { e.preventDefault(); q.focus(); }
});

for (const row of [$('#chips'), $('#modes')]) {
  row.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || row.scrollWidth <= row.clientWidth) return;
    row.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
}
$('#about-link').onclick = (e) => { e.preventDefault(); loadStatus(); $('#data-info').classList.toggle('hidden'); };
document.querySelector('.brand').addEventListener('click', (e) => {
  if (innerWidth <= 640 && !e.target.closest('#panel-toggle')) $('#panel-toggle').click();
});

// ---------------- data status ----------------
let statusAsked = false;
function loadStatus() {
  if (statusAsked) return;
  statusAsked = true;
  $('#data-info').textContent = `${cfg.brand} · map data © OpenStreetMap contributors`;
  api('/api/status').then((s) => {
  const parts = [];
  if (s.search?.osm_data) parts.push(`OSM data ${s.search.osm_data.slice(0, 10)}`);
  if (s.search?.places) parts.push(`${Number(s.search.places).toLocaleString()} places`);
  parts.push(s.routing?.ok ? 'routing on' : 'routing off');
  $('#data-info').textContent = `${cfg.brand} · ${parts.join(' · ')} · map data © OpenStreetMap contributors`;
  }).catch(() => { statusAsked = false; });
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
