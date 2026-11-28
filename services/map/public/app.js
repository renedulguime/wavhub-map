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

const cfg = await api('/config.json');
const state = {
  theme: params.get('style') || saved('theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  lang: saved('lang', 'en'),
  buildings3d: saved('3d', '0') === '1',
  mode: saved('mode', 'car'),
  traffic: !!cfg.traffic && (params.get('traffic') === '1' || saved('traffic', '0') === '1'),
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
  attributionControl: { compact: true },
  pitch: state.buildings3d ? 45 : 0,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
const geolocate = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true });
map.addControl(geolocate, 'top-right');
map.addControl(new maplibregl.FullscreenControl(), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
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
function applyTraffic() {
  if (map.getLayer('traffic')) map.removeLayer('traffic');
  if (map.getSource('traffic')) map.removeSource('traffic');
  $('#traffic-legend').classList.toggle('hidden', !state.traffic);
  if (!state.traffic || !cfg.traffic) return;
  map.addSource('traffic', {
    type: 'raster', tiles: [cfg.traffic.url], tileSize: cfg.traffic.tileSize || 256,
    maxzoom: cfg.traffic.maxzoom || 18, attribution: cfg.traffic.attribution,
  });
  // below the first label layer so street and place names stay readable
  const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol' && l.source === 'wavhub')?.id;
  map.addLayer({ id: 'traffic', type: 'raster', source: 'traffic', minzoom: 6, paint: { 'raster-opacity': 0.9, 'raster-fade-duration': 0 } }, firstLabel);
}
map.on('style.load', applyTraffic);
if (cfg.traffic) {
  setInterval(() => {
    if (state.traffic && !document.hidden && map.isStyleLoaded()) applyTraffic();
  }, (cfg.traffic.refreshSeconds || 120) * 1000);
}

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

function renderResults(list, target = resultsEl, onPick = showPlace) {
  target.replaceChildren(...list.map((r, i) => {
    const li = el('li', { role: 'option' });
    li.innerHTML = `<span class="t">${esc(r.name)}${r.distance_m != null ? `<span class="d">${fmtDist(r.distance_m)}</span>` : ''}</span>
      <span class="s">${esc([prettyCat(r.category), r.address].filter(Boolean).join(' · '))}</span>`;
    li.onclick = () => onPick(r, i);
    return li;
  }));
}

const runSearch = debounce(async () => {
  const text = q.value.trim();
  if (text.length < 2) { resultsEl.replaceChildren(); return; }
  try {
    const { results } = await api(`/api/search?q=${encodeURIComponent(text)}&limit=8${focusParams()}`);
    if (q.value.trim() !== text) return;
    lastResults = results;
    renderResults(results);
    if (!results.length) resultsEl.replaceChildren(el('li', { className: 'note', textContent: 'No results. Try a street, barangay or city name.' }));
  } catch (e) { toast(e.message); }
}, 180);
q.addEventListener('input', () => { $('#place').classList.add('hidden'); runSearch(); });
q.addEventListener('keydown', (e) => { if (e.key === 'Enter' && lastResults[0]) showPlace(lastResults[0]); });

function showPlace(p) {
  resultsEl.replaceChildren();
  clearNearby();
  q.value = p.name;
  placeMarker?.remove();
  placeMarker = new maplibregl.Marker({ element: pin('red') }).setLngLat([p.lon, p.lat]).addTo(map);
  const zoom = { state: 8, county: 10, city: 12, district: 14, locality: 14 }[p.type] || 17;
  map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), zoom), speed: 1.6 });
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
  const box = $('#place');
  box.innerHTML = `
    <div class="cat">${esc(prettyCat(p.category) || p.type || '')}</div>
    <h2>${esc(p.name)}</h2>
    <div class="addr">${esc(p.address || '')}</div>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${k === 'Website' ? `<a href="${esc(/^https?:/.test(v) ? v : `https://${v}`)}" target="_blank" rel="noopener">${esc(v)}</a>` : esc(v)}</dd>`).join('')}
      <dt>Coords</dt><dd>${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}</dd></dl>
    <div class="actions">
      <button class="btn primary" data-a="to">Directions</button>
      <button class="btn" data-a="from">Start here</button>
      <button class="btn" data-a="iso">Reachable area</button>
      <button class="btn" data-a="copy">Copy coords</button>
      <button class="btn" data-a="share">Share</button>
      ${p.osm ? `<a class="btn" href="https://www.openstreetmap.org/${{ N: 'node', W: 'way', R: 'relation' }[p.osm[0]]}/${p.osm.slice(1)}" target="_blank" rel="noopener">OSM</a>` : ''}
    </div>`;
  box.classList.remove('hidden');
  const at = { lon: p.lon, lat: p.lat, label: p.name };
  box.querySelector('[data-a=to]').onclick = () => openDirections(null, at);
  box.querySelector('[data-a=from]').onclick = () => openDirections(at, null);
  box.querySelector('[data-a=iso]').onclick = () => isochrone(at);
  box.querySelector('[data-a=copy]').onclick = () => copy(`${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`);
  box.querySelector('[data-a=share]').onclick = () => share(`${location.origin}/?#map=17/${p.lat.toFixed(5)}/${p.lon.toFixed(5)}`, p.name);
}

// ---------------- nearby categories ----------------
let activeChip = null;
function clearNearby() {
  setOverlay('nearby', { type: 'FeatureCollection', features: [] });
  activeChip?.classList.remove('on');
  activeChip = null;
}
$('#chips').replaceChildren(...cfg.categories.map((c) => {
  const b = el('button', { className: 'chip', textContent: c.label });
  b.onclick = async () => {
    if (activeChip === b) { clearNearby(); resultsEl.replaceChildren(); return; }
    clearNearby();
    activeChip = b;
    b.classList.add('on');
    const center = map.getZoom() >= 11 ? map.getCenter().toArray() : userPos || map.getCenter().toArray();
    try {
      const { results } = await api(`/api/nearby?category=${c.id}&lon=${center[0]}&lat=${center[1]}&radius=${map.getZoom() >= 14 ? 2000 : 6000}&limit=30`);
      setOverlay('nearby', { type: 'FeatureCollection', features: results.map((r) => ({ type: 'Feature', properties: { name: r.name, id: r.id }, geometry: { type: 'Point', coordinates: [r.lon, r.lat] } })) });
      lastResults = results;
      renderResults(results);
      if (!results.length) resultsEl.replaceChildren(el('li', { className: 'note', textContent: `No ${c.label.toLowerCase()} found nearby. Zoom to another area and try again.` }));
      else if (results.length > 1) {
        const b2 = new maplibregl.LngLatBounds();
        results.forEach((r) => b2.extend([r.lon, r.lat]));
        map.fitBounds(b2, { padding: 80, maxZoom: 16 });
      }
    } catch (e) { toast(e.message); }
  };
  return b;
}));
map.on('click', 'nearby-pt', (e) => {
  const r = lastResults.find((x) => x.id === e.features[0].properties.id);
  if (r) showPlace(r);
});
map.on('mouseenter', 'nearby-pt', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'nearby-pt', () => { map.getCanvas().style.cursor = ''; });
map.on('mouseenter', 'poi-label', () => { if (!state.measuring) map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'poi-label', () => { if (!state.measuring) map.getCanvas().style.cursor = ''; });

// ---------------- directions ----------------
const MODE_LABELS = { car: '🚗 Car', motorcycle: '🏍️ Motor', tricycle: '🛺 Tricycle', bike: '🚲 Bike', walk: '🚶 Walk', truck: '🚚 Truck', bus: '🚌 Bus' };
$('#modes').replaceChildren(...cfg.modes.map((m) => {
  const b = el('button', { className: `mode${m === state.mode ? ' on' : ''}`, textContent: MODE_LABELS[m] || m });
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
  if (from !== undefined && from) state.stops[0] = from;
  if (to !== undefined && to) state.stops[state.stops.length - 1] = to;
  if (!state.stops[0] && userPos) state.stops[0] = { lon: userPos[0], lat: userPos[1], label: 'My location' };
  renderStops();
  computeRoute();
}
$('#btn-directions').onclick = () => openDirections();
$('#route-back').onclick = () => {
  $('#view-route').classList.add('hidden');
  $('#view-search').classList.remove('hidden');
};
$('#add-stop').onclick = () => { if (state.stops.length < 10) { state.stops.splice(state.stops.length - 1, 0, null); renderStops(); } };
$('#swap').onclick = () => { state.stops.reverse(); renderStops(); computeRoute(); };
$('#avoid-tolls').onchange = $('#avoid-ferries').onchange = () => computeRoute();

function renderStops() {
  const box = $('#stops');
  const stopResults = $('#stop-results');
  box.replaceChildren(...state.stops.map((s, i) => {
    const input = el('input', {
      type: 'search', value: s?.label || '', autocomplete: 'off',
      placeholder: i === 0 ? 'Start – search or click the map' : i === state.stops.length - 1 ? 'Destination' : `Stop ${i}`,
    });
    const doSearch = debounce(async () => {
      const text = input.value.trim();
      if (text.length < 2) return stopResults.replaceChildren();
      const { results } = await api(`/api/search?q=${encodeURIComponent(text)}&limit=6${focusParams()}`).catch(() => ({ results: [] }));
      const opts = results;
      if (userPos && 'my location'.startsWith(text.toLowerCase())) opts.unshift({ name: 'My location', lon: userPos[0], lat: userPos[1], address: '' });
      renderResults(opts, stopResults, (r) => {
        state.stops[i] = { lon: r.lon, lat: r.lat, label: r.name };
        stopResults.replaceChildren();
        renderStops();
        computeRoute();
      });
    }, 180);
    input.addEventListener('input', doSearch);
    input.addEventListener('focus', () => { state.pickIndex = i; });
    const row = el('div', { className: 'stop' }, el('i', { className: 'dot' }), input);
    if (state.stops.length > 2 && i > 0 && i < state.stops.length - 1) {
      const rm = el('button', { className: 'icon-btn', textContent: '✕', title: 'Remove stop' });
      rm.onclick = () => { state.stops.splice(i, 1); renderStops(); computeRoute(); };
      row.append(rm);
    }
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
  if (pts.length < 2 || state.stops.some((s) => !s)) return;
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
      }),
    });
    state.routes = res.routes;
    state.activeRoute = 0;
    drawRoutes(true);
  } catch (e) {
    $('#routes').replaceChildren(el('div', { className: 'note', textContent: `No route found: ${e.message}` }));
  }
}

function drawRoutes(fit) {
  const { routes, activeRoute } = state;
  setOverlay('route', {
    type: 'FeatureCollection',
    features: routes.map((r, i) => ({ type: 'Feature', properties: { active: i === activeRoute, i }, geometry: r.geometry }))
      .sort((a, b) => Number(a.properties.active) - Number(b.properties.active)),
  });
  $('#routes').replaceChildren(...routes.map((r, i) => {
    const b = el('button', { className: `route-card${i === activeRoute ? ' on' : ''}` });
    b.innerHTML = `<div class="big">${fmtTime(r.duration_s)}</div><div class="sub">${fmtKm(r.distance_km)}${r.has_toll ? ' · toll' : ''}${r.has_ferry ? ' · ferry' : ''}${i ? ' · alternative' : ' · fastest'}</div>`;
    b.onclick = () => { state.activeRoute = i; drawRoutes(false); };
    return b;
  }));
  const r = routes[activeRoute];
  $('#steps').replaceChildren(...(r?.steps || []).map((s) => {
    const li = el('li');
    li.innerHTML = `${esc(s.instruction)}${s.distance_km ? `<span>${fmtKm(s.distance_km)} · ${fmtTime(s.duration_s)}</span>` : ''}`;
    li.onclick = () => s.location && map.flyTo({ center: s.location, zoom: 17 });
    return li;
  }));
  if (fit && r) {
    const b = new maplibregl.LngLatBounds();
    r.geometry.coordinates.forEach((c) => b.extend(c));
    map.fitBounds(b, { padding: { top: 60, bottom: 60, left: innerWidth > 640 ? 420 : 40, right: 60 } });
  }
}
map.on('click', 'route-alt', (e) => { state.activeRoute = e.features[0].properties.i; drawRoutes(false); });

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
  item('Measure distance from here', () => { startMeasure(); addMeasurePoint([lng, lat]); });
  item('Copy coordinates', () => copy(`${lat.toFixed(6)}, ${lng.toFixed(6)}`));
  item('Clear map', () => {
    placeMarker?.remove(); clearNearby();
    setOverlay('iso', { type: 'FeatureCollection', features: [] });
  });
  const { x, y } = e.point;
  ctx.style.left = `${Math.min(x, innerWidth - 220)}px`;
  ctx.style.top = `${Math.min(y, innerHeight - 320)}px`;
  ctx.classList.remove('hidden');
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
  }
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
if (cfg.traffic) {
  $('#opt-traffic-row').classList.remove('hidden');
  $('#opt-traffic').checked = state.traffic;
  $('#opt-traffic').onchange = (e) => {
    state.traffic = e.target.checked;
    save('traffic', state.traffic ? '1' : '0');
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

// ---------------- data status ----------------
api('/api/status').then((s) => {
  const parts = [];
  if (s.search?.osm_data) parts.push(`OSM data ${s.search.osm_data.slice(0, 10)}`);
  if (s.search?.places) parts.push(`${Number(s.search.places).toLocaleString()} places`);
  parts.push(s.routing?.ok ? 'routing on' : 'routing off');
  $('#data-info').textContent = parts.join(' · ');
}).catch(() => {});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
