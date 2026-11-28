// WAVHub map styles, generated for the OpenMapTiles vector schema produced by Planetiler.
// No sprite sheet is needed: POIs are drawn as coloured dots with labels.

const THEMES = {
  light: {
    bg: '#f6f4ef', water: '#a9d3f0', waterLine: '#7fbce6', waterText: '#3b78a8',
    wood: '#cfe5c1', grass: '#dcedcc', sand: '#f1e7c4', wetland: '#d4e6dc', farm: '#eef0d8',
    residential: '#efebe4', commercial: '#f6e7e4', industrial: '#ece6ef', park: '#cde8bf',
    hospital: '#fbe3e3', school: '#f4ecd2', cemetery: '#d8e4d2', aeroway: '#e5e4ee',
    building: '#e2ddd5', buildingLine: '#d2ccc2', building3d: '#ddd6cc',
    motorway: '#f5a867', motorwayCase: '#d9803d', trunk: '#f8c27a', trunkCase: '#d99b4b',
    primary: '#fde39b', primaryCase: '#d8b663', secondary: '#fff4c2', secondaryCase: '#cdbf86',
    minor: '#ffffff', minorCase: '#d3cec6', path: '#a59c8f', rail: '#9a958e', ferry: '#6aa5d6',
    boundary: '#a58bb8', boundaryCountry: '#7c5d99',
    text: '#3a3631', textHalo: 'rgba(255,255,255,0.92)', roadText: '#4a453f', placeText: '#1f1c19',
  },
  dark: {
    bg: '#14171c', water: '#0f2a40', waterLine: '#173b57', waterText: '#6fa3cc',
    wood: '#17261d', grass: '#192a1f', sand: '#2a2719', wetland: '#16261f', farm: '#1c211a',
    residential: '#1a1d23', commercial: '#221d22', industrial: '#1f1d25', park: '#17291c',
    hospital: '#2a1a1d', school: '#25221a', cemetery: '#1a241c', aeroway: '#1f2029',
    building: '#23272e', buildingLine: '#2c3139', building3d: '#2a2f37',
    motorway: '#b8733a', motorwayCase: '#6e4220', trunk: '#9a6d38', trunkCase: '#5a3f1f',
    primary: '#7d6a3c', primaryCase: '#4a3f24', secondary: '#4b4a40', secondaryCase: '#33322b',
    minor: '#33373f', minorCase: '#23262c', path: '#5b5c60', rail: '#4c4f56', ferry: '#2f6a99',
    boundary: '#7b6a8c', boundaryCountry: '#9c84b5',
    text: '#c9ccd1', textHalo: 'rgba(10,12,15,0.9)', roadText: '#b7bbc2', placeText: '#eceef1',
  },
};
THEMES.streets = {
  ...THEMES.light,
  bg: '#f2efe9', minor: '#ffffff', minorCase: '#bfb8ad', building: '#d9d0c4',
  primary: '#fcd277', secondary: '#fbeaa0', motorway: '#ef8a4d', trunk: '#f4ad62',
};
// Drawn over satellite imagery: light roads, white labels with a dark outline
THEMES.satellite = {
  ...THEMES.dark,
  bg: '#0b1620', waterLine: '#7fbce6', waterText: '#bfe0f7',
  motorway: '#f7c66b', motorwayCase: '#3a2a10', trunk: '#f7d98a', trunkCase: '#3a2a10',
  primary: '#f5e6a3', primaryCase: '#2a2a2a', secondary: '#ffffff', secondaryCase: '#2a2a2a',
  minor: '#ffffff', minorCase: '#1f1f1f', path: '#ffffff', rail: '#e6e6e6', ferry: '#9fd0f5',
  boundary: '#f2d9ff', boundaryCountry: '#ffffff',
  text: '#ffffff', textHalo: 'rgba(0,0,0,0.85)', roadText: '#ffffff', placeText: '#ffffff',
};

// POI dot colour by OpenMapTiles poi class
const POI_COLORS = [
  'hospital', '#e0464a', 'doctors', '#e0464a', 'pharmacy', '#e0464a', 'dentist', '#e0464a',
  'police', '#3f5fb5', 'fire_station', '#d64b2a', 'town_hall', '#6b57b8',
  'school', '#b78a2e', 'college', '#b78a2e', 'library', '#b78a2e', 'kindergarten', '#b78a2e',
  'restaurant', '#e07a2a', 'fast_food', '#e07a2a', 'cafe', '#e07a2a', 'bar', '#e07a2a', 'ice_cream', '#e07a2a', 'bakery', '#e07a2a',
  'grocery', '#3a9c5a', 'shop', '#3a9c5a', 'clothing_store', '#3a9c5a', 'convenience', '#3a9c5a', 'mall', '#3a9c5a', 'department_store', '#3a9c5a',
  'fuel', '#555b66', 'parking', '#5a74a8', 'car', '#555b66', 'car_repair', '#555b66',
  'bank', '#2f7d7a', 'atm', '#2f7d7a', 'money_transfer', '#2f7d7a',
  'lodging', '#8c4fa8', 'hotel', '#8c4fa8',
  'place_of_worship', '#6f6f6f', 'religion', '#6f6f6f',
  'park', '#4f9a45', 'garden', '#4f9a45', 'playground', '#4f9a45', 'sports', '#4f9a45', 'stadium', '#4f9a45', 'swimming', '#3a8fd1',
  'bus', '#2c7fb8', 'railway', '#2c7fb8', 'ferry_terminal', '#2c7fb8', 'airport', '#2c7fb8', 'aerialway', '#2c7fb8',
  'attraction', '#c2417a', 'museum', '#c2417a', 'monument', '#c2417a', 'castle', '#c2417a', 'beach', '#d9a637', 'campsite', '#4f9a45',
];

const FONT = {
  regular: ['Noto Sans Regular'],
  bold: ['Noto Sans Bold'],
  italic: ['Noto Sans Italic'],
};

function nameExpr(lang) {
  if (lang === 'local') return ['coalesce', ['get', 'name'], ['get', 'name:latin']];
  return ['coalesce', ['get', `name:${lang}`], ['get', 'name:latin'], ['get', 'name']];
}

const zoomWidth = (stops) => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops.flat()];

export function buildStyle({ theme = 'light', lang = 'en', baseUrl, brand = 'WAVHub Map', buildings3d = false, satellite = DEFAULT_SATELLITE }) {
  const c = THEMES[theme] || THEMES.light;
  const name = nameExpr(lang);
  const src = 'wavhub';

  const roadClasses = [
    // [class filter, fill colour, casing colour, width stops, minzoom]
    ['motorway', c.motorway, c.motorwayCase, [[5, 0.8], [10, 2.5], [14, 7], [18, 26]], 5],
    ['trunk', c.trunk, c.trunkCase, [[5, 0.6], [10, 2], [14, 6], [18, 24]], 5],
    ['primary', c.primary, c.primaryCase, [[7, 0.5], [10, 1.6], [14, 5], [18, 22]], 7],
    ['secondary', c.secondary, c.secondaryCase, [[9, 0.5], [12, 1.6], [14, 4], [18, 18]], 9],
    ['tertiary', c.secondary, c.secondaryCase, [[10, 0.4], [12, 1.2], [14, 3.5], [18, 16]], 10],
    ['minor', c.minor, c.minorCase, [[12, 0.4], [14, 2.4], [18, 14]], 12],
    ['service', c.minor, c.minorCase, [[13, 0.3], [15, 1.4], [18, 8]], 13],
  ];

  const roadFilter = (cls, brunnel) => {
    const f = ['all', ['==', ['get', 'class'], cls]];
    if (brunnel === 'tunnel') f.push(['==', ['get', 'brunnel'], 'tunnel']);
    else if (brunnel === 'bridge') f.push(['==', ['get', 'brunnel'], 'bridge']);
    else f.push(['!', ['in', ['get', 'brunnel'], ['literal', ['tunnel', 'bridge']]]]);
    return f;
  };

  const roadLayers = (brunnel) => {
    const casings = [];
    const fills = [];
    for (const [cls, fill, casing, stops, minzoom] of roadClasses) {
      const id = `road-${brunnel}-${cls}`;
      const caseStops = stops.map(([z, w]) => [z, w * 1.45 + (z >= 12 ? 0.8 : 0.3)]);
      casings.push({
        id: `${id}-casing`, type: 'line', source: src, 'source-layer': 'transportation', minzoom: Math.max(minzoom, 9),
        filter: roadFilter(cls, brunnel),
        layout: { 'line-cap': brunnel === 'tunnel' ? 'butt' : 'round', 'line-join': 'round' },
        paint: {
          'line-color': casing, 'line-width': zoomWidth(caseStops),
          ...(brunnel === 'tunnel' ? { 'line-dasharray': [0.6, 0.4] } : {}),
        },
      });
      fills.push({
        id, type: 'line', source: src, 'source-layer': 'transportation', minzoom,
        filter: roadFilter(cls, brunnel),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': fill, 'line-width': zoomWidth(stops), ...(brunnel === 'tunnel' ? { 'line-opacity': 0.7 } : {}) },
      });
    }
    return [...casings, ...fills];
  };

  const landuse = (id, classes, color, minzoom = 8) => ({
    id, type: 'fill', source: src, 'source-layer': 'landuse', minzoom,
    filter: ['in', ['get', 'class'], ['literal', classes]],
    paint: { 'fill-color': color },
  });
  const landcover = (id, classes, color, opacity = 1) => ({
    id, type: 'fill', source: src, 'source-layer': 'landcover',
    filter: ['in', ['get', 'class'], ['literal', classes]],
    paint: { 'fill-color': color, 'fill-opacity': opacity },
  });

  const textPaint = (color = c.text, haloWidth = 1.4) => ({
    'text-color': color, 'text-halo-color': c.textHalo, 'text-halo-width': haloWidth, 'text-halo-blur': 0.4,
  });

  const placeLayer = (id, classes, sizeStops, minzoom, maxzoom, bold = false) => ({
    id, type: 'symbol', source: src, 'source-layer': 'place', minzoom, maxzoom,
    filter: ['in', ['get', 'class'], ['literal', classes]],
    layout: {
      'text-field': name, 'text-font': bold ? FONT.bold : FONT.regular,
      'text-size': ['interpolate', ['linear'], ['zoom'], ...sizeStops.flat()],
      'text-max-width': 8, 'text-padding': 2,
      ...(classes.includes('country') || classes.includes('state') ? { 'text-transform': 'uppercase', 'text-letter-spacing': 0.08 } : {}),
    },
    paint: textPaint(c.placeText, 1.6),
  });

  const layers = [
    { id: 'background', type: 'background', paint: { 'background-color': c.bg } },
    landcover('landcover-farm', ['farmland'], c.farm, 0.7),
    landcover('landcover-grass', ['grass'], c.grass),
    landcover('landcover-wood', ['wood'], c.wood),
    landcover('landcover-wetland', ['wetland'], c.wetland),
    landcover('landcover-sand', ['sand'], c.sand),
    landuse('landuse-residential', ['residential', 'suburb', 'neighbourhood', 'quarter'], c.residential, 9),
    landuse('landuse-commercial', ['commercial', 'retail'], c.commercial, 11),
    landuse('landuse-industrial', ['industrial', 'garages', 'railway', 'quarry'], c.industrial, 11),
    landuse('landuse-hospital', ['hospital'], c.hospital, 11),
    landuse('landuse-school', ['school', 'university', 'college', 'kindergarten'], c.school, 11),
    landuse('landuse-cemetery', ['cemetery'], c.cemetery, 11),
    landuse('landuse-sport', ['stadium', 'pitch', 'track', 'playground', 'theme_park', 'zoo'], c.park, 11),
    { id: 'park', type: 'fill', source: src, 'source-layer': 'park', paint: { 'fill-color': c.park, 'fill-opacity': 0.75 } },
    { id: 'water', type: 'fill', source: src, 'source-layer': 'water', filter: ['!=', ['get', 'brunnel'], 'tunnel'], paint: { 'fill-color': c.water } },
    {
      id: 'waterway', type: 'line', source: src, 'source-layer': 'waterway', minzoom: 8,
      filter: ['!=', ['get', 'brunnel'], 'tunnel'],
      paint: {
        'line-color': c.waterLine,
        'line-width': ['interpolate', ['linear'], ['zoom'], 8, ['match', ['get', 'class'], 'river', 1, 0.3], 14, ['match', ['get', 'class'], 'river', 4, 1.2], 18, ['match', ['get', 'class'], 'river', 12, 3]],
      },
    },
    {
      id: 'aeroway-area', type: 'fill', source: src, 'source-layer': 'aeroway', minzoom: 10,
      filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': c.aeroway },
    },
    {
      id: 'aeroway-runway', type: 'line', source: src, 'source-layer': 'aeroway', minzoom: 10,
      filter: ['all', ['==', ['geometry-type'], 'LineString'], ['in', ['get', 'class'], ['literal', ['runway', 'taxiway']]]],
      paint: { 'line-color': c.minor, 'line-width': zoomWidth([[10, 1], [14, ['match', ['get', 'class'], 'runway', 18, 5]], [18, ['match', ['get', 'class'], 'runway', 70, 20]]].map(([z, w]) => [z, w])) },
    },
    ...roadLayers('tunnel'),
    {
      id: 'building', type: 'fill', source: src, 'source-layer': 'building', minzoom: 13,
      layout: { visibility: buildings3d ? 'none' : 'visible' },
      paint: { 'fill-color': c.building, 'fill-outline-color': c.buildingLine, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0.4, 15, 1] },
    },
    {
      id: 'road-path', type: 'line', source: src, 'source-layer': 'transportation', minzoom: 14,
      filter: ['in', ['get', 'class'], ['literal', ['path', 'track']]],
      paint: { 'line-color': c.path, 'line-width': zoomWidth([[14, 0.6], [18, 2.2]]), 'line-dasharray': [2, 1.2] },
    },
    ...roadLayers('ground'),
    {
      id: 'rail', type: 'line', source: src, 'source-layer': 'transportation', minzoom: 9,
      filter: ['in', ['get', 'class'], ['literal', ['rail', 'transit']]],
      paint: { 'line-color': c.rail, 'line-width': zoomWidth([[9, 0.6], [14, 1.6], [18, 3]]) },
    },
    {
      id: 'rail-hatch', type: 'line', source: src, 'source-layer': 'transportation', minzoom: 13,
      filter: ['in', ['get', 'class'], ['literal', ['rail', 'transit']]],
      paint: { 'line-color': c.rail, 'line-width': zoomWidth([[13, 3], [18, 8]]), 'line-dasharray': [0.15, 3] },
    },
    {
      id: 'ferry', type: 'line', source: src, 'source-layer': 'transportation', minzoom: 7,
      filter: ['==', ['get', 'class'], 'ferry'],
      paint: { 'line-color': c.ferry, 'line-width': 1.1, 'line-dasharray': [3, 2], 'line-opacity': 0.8 },
    },
    ...roadLayers('bridge'),
    {
      id: 'building-3d', type: 'fill-extrusion', source: src, 'source-layer': 'building', minzoom: 14,
      layout: { visibility: buildings3d ? 'visible' : 'none' },
      paint: {
        'fill-extrusion-color': c.building3d,
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.88,
      },
    },
    {
      id: 'boundary-admin', type: 'line', source: src, 'source-layer': 'boundary', minzoom: 5,
      filter: ['all', ['in', ['get', 'admin_level'], ['literal', [3, 4, 6]]], ['!=', ['get', 'maritime'], 1]],
      paint: {
        'line-color': c.boundary, 'line-dasharray': [3, 2],
        'line-width': ['interpolate', ['linear'], ['zoom'], 5, ['match', ['get', 'admin_level'], 6, 0.3, 0.7], 12, ['match', ['get', 'admin_level'], 6, 1, 1.6]],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.5, 9, 0.8],
      },
    },
    {
      id: 'boundary-country', type: 'line', source: src, 'source-layer': 'boundary',
      filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1], ['!=', ['get', 'disputed'], 1]],
      paint: { 'line-color': c.boundaryCountry, 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.8, 10, 2.4] },
    },
    {
      id: 'waterway-name', type: 'symbol', source: src, 'source-layer': 'waterway', minzoom: 12,
      filter: ['==', ['get', 'class'], 'river'],
      layout: { 'symbol-placement': 'line', 'text-field': name, 'text-font': FONT.italic, 'text-size': 11, 'symbol-spacing': 400 },
      paint: textPaint(c.waterText),
    },
    {
      id: 'water-name', type: 'symbol', source: src, 'source-layer': 'water_name',
      layout: {
        'text-field': name, 'text-font': FONT.italic, 'text-max-width': 6,
        'text-size': ['match', ['get', 'class'], 'ocean', 15, 'sea', 13, 'bay', 12, 11],
        'text-letter-spacing': ['match', ['get', 'class'], ['ocean', 'sea'], 0.2, 0.05],
      },
      paint: textPaint(c.waterText),
    },
    {
      id: 'road-name', type: 'symbol', source: src, 'source-layer': 'transportation_name', minzoom: 13,
      filter: ['!', ['in', ['get', 'class'], ['literal', ['ferry', 'rail', 'transit']]]],
      layout: {
        'symbol-placement': 'line', 'text-field': name, 'text-font': FONT.regular,
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10, 18, 14], 'text-max-angle': 30, 'symbol-spacing': 280,
      },
      paint: textPaint(c.roadText, 1.6),
    },
    {
      id: 'road-ref', type: 'symbol', source: src, 'source-layer': 'transportation_name', minzoom: 9, maxzoom: 15,
      filter: ['all', ['has', 'ref'], ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary']]]],
      layout: { 'symbol-placement': 'line', 'text-field': ['get', 'ref'], 'text-font': FONT.bold, 'text-size': 10, 'symbol-spacing': 500, 'text-rotation-alignment': 'viewport' },
      paint: { 'text-color': '#ffffff', 'text-halo-color': c.motorwayCase, 'text-halo-width': 3 },
    },
    {
      id: 'housenumber', type: 'symbol', source: src, 'source-layer': 'housenumber', minzoom: 17,
      layout: { 'text-field': ['get', 'housenumber'], 'text-font': FONT.regular, 'text-size': 10 },
      paint: textPaint('#8a8379', 1),
    },
    {
      id: 'poi-dot', type: 'circle', source: src, 'source-layer': 'poi', minzoom: 14,
      filter: ['<=', ['get', 'rank'], ['step', ['zoom'], 6, 15, 20, 16, 40, 17, 9999]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 2.6, 18, 5],
        'circle-color': ['match', ['get', 'class'], ...POI_COLORS, '#7a7f88'],
        'circle-stroke-color': c.textHalo, 'circle-stroke-width': 1.2,
      },
    },
    {
      id: 'poi-label', type: 'symbol', source: src, 'source-layer': 'poi', minzoom: 15,
      filter: ['all', ['has', 'name'], ['<=', ['get', 'rank'], ['step', ['zoom'], 20, 16, 40, 17, 9999]]],
      layout: {
        'text-field': name, 'text-font': FONT.regular, 'text-size': 11, 'text-max-width': 8,
        'text-anchor': 'top', 'text-offset': [0, 0.6], 'text-padding': 2, 'symbol-sort-key': ['get', 'rank'],
      },
      paint: textPaint(['match', ['get', 'class'], ...POI_COLORS, c.text], 1.4),
    },
    {
      id: 'airport-label', type: 'symbol', source: src, 'source-layer': 'aerodrome_label', minzoom: 9,
      layout: { 'text-field': ['coalesce', ['get', 'iata'], name], 'text-font': FONT.bold, 'text-size': 12 },
      paint: textPaint('#2c7fb8'),
    },
    {
      id: 'mountain-peak', type: 'symbol', source: src, 'source-layer': 'mountain_peak', minzoom: 10,
      filter: ['<=', ['get', 'rank'], 5],
      layout: {
        'text-field': ['format', '▲ ', {}, name, {}, ['case', ['has', 'ele'], ['concat', '\n', ['to-string', ['get', 'ele']], ' m'], ''], { 'font-scale': 0.85 }],
        'text-font': FONT.italic, 'text-size': 11,
      },
      paint: textPaint('#7a5b3a'),
    },
    placeLayer('place-neighbourhood', ['neighbourhood', 'quarter', 'isolated_dwelling'], [[13, 10], [17, 13]], 13, 20),
    placeLayer('place-hamlet', ['hamlet', 'locality'], [[12, 10], [16, 13]], 12, 20),
    placeLayer('place-village', ['village', 'suburb'], [[10, 10], [15, 14]], 10, 20),
    placeLayer('place-island', ['island', 'islet', 'archipelago'], [[6, 10], [12, 14]], 6, 20),
    placeLayer('place-town', ['town'], [[7, 10], [14, 16]], 7, 20),
    placeLayer('place-city', ['city'], [[4, 11], [8, 14], [14, 20]], 4, 20, true),
    placeLayer('place-state', ['state', 'province'], [[5, 10], [8, 13]], 5, 9, true),
    placeLayer('place-country', ['country'], [[2, 11], [6, 16]], 0, 7, true),
  ];

  const sources = {
    [src]: { type: 'vector', url: `${baseUrl}/tiles.json`, attribution: '© WAVHub · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' },
  };

  // Satellite = hybrid: imagery underneath, WAVHub's own roads, boundaries, labels and POIs on top.
  let finalLayers = layers;
  if (theme === 'satellite') {
    sources.imagery = {
      type: 'raster',
      tiles: [satellite.url],
      tileSize: 256,
      maxzoom: satellite.maxzoom,
      attribution: satellite.attribution,
    };
    finalLayers = [
      { id: 'background', type: 'background', paint: { 'background-color': c.bg } },
      { id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-fade-duration': 150 } },
      ...layers
        // the photo already shows land, water and buildings: keep only lines, dots and text
        .filter((l) => ['line', 'symbol', 'circle'].includes(l.type) && !['waterway', 'aeroway-runway', 'rail-hatch'].includes(l.id))
        .map((l) => {
          if (l.type !== 'line' || !l.id.startsWith('road-')) return l;
          const casing = l.id.endsWith('-casing');
          // roads stay see-through so the imagery shows; small streets only appear when zoomed in
          const minor = /-(minor|service)(-casing)?$/.test(l.id) || l.id === 'road-path';
          return {
            ...l,
            minzoom: minor ? Math.max(l.minzoom || 0, 14) : l.minzoom,
            paint: { ...l.paint, 'line-opacity': casing ? 0.35 : minor ? 0.45 : 0.75 },
          };
        }),
    ];
  }

  return {
    version: 8,
    name: `${brand} – ${theme}`,
    metadata: { 'wavhub:theme': theme, 'wavhub:lang': lang },
    sources,
    glyphs: `${baseUrl}/fonts/{fontstack}/{range}.pbf`,
    layers: finalLayers,
  };
}

export const DEFAULT_SATELLITE = {
  url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  maxzoom: 18,
  attribution: 'Imagery © <a href="https://www.esri.com/">Esri</a>, Maxar, Earthstar Geographics',
};

export const THEME_NAMES = Object.keys(THEMES);
