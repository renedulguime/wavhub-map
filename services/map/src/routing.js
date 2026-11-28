// Thin client for the WAVHub routing service (Valhalla). Turns Valhalla responses into GeoJSON.
export const MODES = {
  car: 'auto',
  motorcycle: 'motorcycle',
  bike: 'bicycle',
  walk: 'pedestrian',
  truck: 'truck',
  bus: 'bus',
  tricycle: 'motor_scooter', // closest Valhalla profile for tricycles / scooters
};

export function decodePolyline6(str) {
  const coords = [];
  let index = 0, lat = 0, lon = 0;
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lon += delta;
    }
    coords.push([lon / 1e6, lat / 1e6]);
  }
  return coords;
}

export class Router {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
  }

  get enabled() {
    return !!this.baseUrl;
  }

  async call(endpoint, body, timeoutMs = 20000) {
    if (!this.baseUrl) throw Object.assign(new Error('Routing service not configured (set VALHALLA_URL)'), { status: 503 });
    const res = await fetch(`${this.baseUrl}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(json.error || json.status || `Routing error ${res.status}`), { status: res.status === 400 ? 400 : 502, detail: json });
    }
    return json;
  }

  async status() {
    if (!this.baseUrl) return { enabled: false };
    try {
      const res = await fetch(`${this.baseUrl}/status`, { signal: AbortSignal.timeout(3000) });
      return { enabled: true, ok: res.ok, ...(await res.json().catch(() => ({}))) };
    } catch (e) {
      return { enabled: true, ok: false, error: e.message };
    }
  }

  /** points: [[lon,lat], ...] (2+), mode: key of MODES */
  async route(points, { mode = 'car', alternates = 2, language = 'en-US', avoidTolls = false, avoidFerries = false, avoidHighways = false } = {}) {
    const costing = MODES[mode] || 'auto';
    const costingOpts = {};
    if (['auto', 'motorcycle', 'truck', 'bus', 'motor_scooter'].includes(costing)) {
      costingOpts[costing] = {
        use_tolls: avoidTolls ? 0 : 0.5,
        use_ferry: avoidFerries ? 0 : 0.5,
        use_highways: avoidHighways ? 0 : 1,
      };
    }
    const json = await this.call('route', {
      locations: points.map(([lon, lat], i) => ({ lon, lat, type: i === 0 || i === points.length - 1 ? 'break' : 'through' })),
      costing,
      costing_options: costingOpts,
      alternates: points.length === 2 ? alternates : 0,
      directions_options: { units: 'kilometers', language },
      units: 'kilometers',
    });
    const trips = [json.trip, ...(json.alternates || []).map((a) => a.trip)].filter(Boolean);
    return {
      mode,
      routes: trips.map((trip) => {
        const coords = trip.legs.flatMap((leg, i) => {
          const c = decodePolyline6(leg.shape);
          return i === 0 ? c : c.slice(1);
        });
        return {
          distance_km: +trip.summary.length.toFixed(2),
          duration_s: Math.round(trip.summary.time),
          has_toll: !!trip.summary.has_toll,
          has_ferry: !!trip.summary.has_ferry,
          geometry: { type: 'LineString', coordinates: coords },
          steps: trip.legs.flatMap((leg) => {
            const c = decodePolyline6(leg.shape);
            return leg.maneuvers.map((m) => ({
              instruction: m.instruction,
              verbal: m.verbal_pre_transition_instruction,
              street: (m.street_names || []).join(' / ') || undefined,
              distance_km: +m.length.toFixed(3),
              duration_s: Math.round(m.time),
              type: m.type,
              location: c[m.begin_shape_index],
            }));
          }),
        };
      }),
    };
  }

  /** Areas reachable within N minutes. */
  async isochrone([lon, lat], { mode = 'car', minutes = [10, 20, 30] } = {}) {
    const colors = ['2e7d32', 'f9a825', 'c62828', '6a1b9a'];
    return this.call('isochrone', {
      locations: [{ lon, lat }],
      costing: MODES[mode] || 'auto',
      contours: minutes.slice(0, 4).map((time, i) => ({ time, color: colors[i] })),
      polygons: true,
      denoise: 0.3,
      generalize: 60,
    });
  }

  /** Distance/time table between many origins and destinations (delivery, dispatch). */
  async matrix(sources, targets, { mode = 'car' } = {}) {
    const json = await this.call('sources_to_targets', {
      sources: sources.map(([lon, lat]) => ({ lon, lat })),
      targets: targets.map(([lon, lat]) => ({ lon, lat })),
      costing: MODES[mode] || 'auto',
      units: 'kilometers',
    });
    return {
      mode,
      matrix: json.sources_to_targets.map((row) => row.map((c) => ({ distance_km: c.distance, duration_s: c.time }))),
    };
  }

  /** Best visiting order for many stops (traveling salesman), start and end fixed. */
  async optimize(points, { mode = 'car' } = {}) {
    const json = await this.call('optimized_route', {
      locations: points.map(([lon, lat]) => ({ lon, lat })),
      costing: MODES[mode] || 'auto',
      units: 'kilometers',
    }, 45000);
    const trip = json.trip;
    return {
      mode,
      order: trip.locations.map((l) => l.original_index),
      distance_km: +trip.summary.length.toFixed(2),
      duration_s: Math.round(trip.summary.time),
      geometry: { type: 'LineString', coordinates: trip.legs.flatMap((leg, i) => (i ? decodePolyline6(leg.shape).slice(1) : decodePolyline6(leg.shape))) },
    };
  }

  /** Snap a GPS trace to roads (map matching for fleet / tracking). */
  async snap(points, { mode = 'car' } = {}) {
    const json = await this.call('trace_route', {
      shape: points.map(([lon, lat]) => ({ lon, lat })),
      costing: MODES[mode] || 'auto',
      shape_match: 'map_snap',
    }, 30000);
    return {
      distance_km: +json.trip.summary.length.toFixed(2),
      geometry: { type: 'LineString', coordinates: json.trip.legs.flatMap((l) => decodePolyline6(l.shape)) },
    };
  }
}
