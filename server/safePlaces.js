const OVERPASS_PRIMARY_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_MIRROR_URL = 'https://overpass.kumi.systems/api/interpreter';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

const CATEGORY_LABELS = Object.freeze({
  police: 'Police Station',
  hospital: 'Hospital',
  clinic: 'Clinic',
  fire_station: 'Fire Station',
  pharmacy: 'Pharmacy'
});

const CATEGORY_PRIORITY = Object.freeze({
  police: 0,
  hospital: 1,
  fire_station: 2,
  clinic: 3,
  pharmacy: 4
});

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function formatDistanceText(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

function buildOverpassQuery(lat, lng, radius) {
  return `[out:json][timeout:4];
(
  node["amenity"~"^(police|hospital|clinic|fire_station|pharmacy)$"](around:${radius},${lat},${lng});
  way["amenity"~"^(police|hospital|clinic|fire_station|pharmacy)$"](around:${radius},${lat},${lng});
);
out center 25;`;
}

function formatOsmAddress(tags = {}) {
  if (tags['addr:full']) return String(tags['addr:full']).trim();
  const parts = [
    [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ').trim(),
    tags['addr:suburb'] || tags['addr:neighbourhood'] || '',
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'] || '',
    tags['addr:state'] || ''
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  return parts.join(', ');
}

function normalizeOverpassElements(elements, originLat, originLng) {
  const out = [];
  for (const el of elements || []) {
    const pLat = Number(el.lat ?? el.center?.lat);
    const pLng = Number(el.lon ?? el.center?.lon);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
    const tags = el.tags || {};
    const category = String(tags.amenity || '').toLowerCase();
    if (!CATEGORY_LABELS[category]) continue;
    const categoryLabel = CATEGORY_LABELS[category];
    const name = String(tags.name || tags['name:en'] || categoryLabel).trim();
    const distanceMeters = haversineMeters(originLat, originLng, pLat, pLng);
    const address = formatOsmAddress(tags);
    const phone = String(tags['contact:phone'] || tags.phone || '').trim();
    out.push({
      id: `${el.type || 'node'}/${el.id ?? `${pLat.toFixed(5)},${pLng.toFixed(5)}`}`,
      name,
      category,
      categoryLabel,
      lat: Number(pLat.toFixed(6)),
      lng: Number(pLng.toFixed(6)),
      distanceMeters,
      distanceText: formatDistanceText(distanceMeters),
      address,
      phone,
      mapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${pLat},${pLng}`
    });
  }
  return out;
}

function normalizeNominatimResults(items, fallbackCategory, originLat, originLng) {
  const out = [];
  for (const item of items || []) {
    const pLat = Number(item.lat);
    const pLng = Number(item.lon);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
    const type = String(item.type || item.category || fallbackCategory || '').toLowerCase();
    const category = CATEGORY_LABELS[type] ? type : fallbackCategory;
    const categoryLabel = CATEGORY_LABELS[category] || 'Safe Place';
    const rawName = item.name || (item.display_name ? String(item.display_name).split(',')[0] : '');
    const name = String(rawName || categoryLabel).trim();
    const distanceMeters = haversineMeters(originLat, originLng, pLat, pLng);
    const address = String(item.display_name || '').trim();
    const phone = String(item.extratags?.phone || item.extratags?.['contact:phone'] || '').trim();
    out.push({
      id: `nominatim/${item.osm_type || 'node'}/${item.osm_id || `${pLat.toFixed(5)},${pLng.toFixed(5)}`}`,
      name,
      category,
      categoryLabel,
      lat: Number(pLat.toFixed(6)),
      lng: Number(pLng.toFixed(6)),
      distanceMeters,
      distanceText: formatDistanceText(distanceMeters),
      address,
      phone,
      mapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${pLat},${pLng}`
    });
  }
  return out;
}

function dedupeAndSortPlaces(places, radiusMeters) {
  const seen = new Set();
  const filtered = [];
  for (const place of places) {
    if (place.distanceMeters > radiusMeters * 1.25) continue;
    const key = `${place.name.toLowerCase()}|${place.lat.toFixed(3)}|${place.lng.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filtered.push(place);
  }
  filtered.sort((a, b) => {
    if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
    const pa = CATEGORY_PRIORITY[a.category] ?? 99;
    const pb = CATEGORY_PRIORITY[b.category] ?? 99;
    return pa - pb;
  });
  return filtered.slice(0, 12);
}

async function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createSafePlacesLookup({ fetchImpl, cacheTtlMs = 120000 } = {}) {
  const cache = new Map();

  async function queryOverpass(fetchFn, endpoint, query, timeoutMs) {
    const res = await fetchWithTimeout(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          'User-Agent': 'ResQnetSafetyApp/1.0'
        },
        body: new URLSearchParams({ data: query }).toString()
      },
      timeoutMs
    );
    if (!res?.ok) {
      throw new Error(`Overpass HTTP ${res?.status || 'error'}`);
    }
    const data = await res.json();
    return Array.isArray(data?.elements) ? data.elements : [];
  }

  async function queryNominatim(fetchFn, lat, lng, radiusMeters) {
    const deltaLat = radiusMeters / 111320;
    const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    const deltaLng = radiusMeters / (111320 * cosLat);
    const viewbox = `${(lng - deltaLng).toFixed(5)},${(lat + deltaLat).toFixed(5)},${(lng + deltaLng).toFixed(5)},${(lat - deltaLat).toFixed(5)}`;

    const queries = [
      { q: 'police station', category: 'police' },
      { q: 'hospital', category: 'hospital' }
    ];

    const settled = await Promise.allSettled(
      queries.map(async ({ q, category }) => {
        const params = new URLSearchParams({
          q,
          format: 'jsonv2',
          addressdetails: '1',
          extratags: '1',
          bounded: '1',
          viewbox,
          limit: '8'
        });
        const res = await fetchWithTimeout(
          fetchFn,
          `${NOMINATIM_SEARCH_URL}?${params.toString()}`,
          {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'User-Agent': 'ResQnetSafetyApp/1.0'
            }
          },
          2500
        );
        if (!res?.ok) throw new Error(`Nominatim HTTP ${res?.status || 'error'}`);
        const items = await res.json();
        return normalizeNominatimResults(Array.isArray(items) ? items : [], category, lat, lng);
      })
    );

    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    if (!fulfilled.length) {
      throw new Error('Nominatim lookup failed');
    }
    return fulfilled.flatMap((s) => s.value);
  }

  return async function lookupSafePlaces({ lat: rawLat, lng: rawLng, radius: rawRadius } = {}) {
    const normLat = typeof rawLat === 'string' ? rawLat.trim() : rawLat;
    const normLng = typeof rawLng === 'string' ? rawLng.trim() : rawLng;
    const normRadius = typeof rawRadius === 'string' ? rawRadius.trim() : rawRadius;

    if (normLat === undefined || normLat === null || normLat === '' || normLng === undefined || normLng === null || normLng === '') {
      const err = new Error('Valid "lat" and "lng" query parameters are required.');
      err.statusCode = 400;
      throw err;
    }
    const lat = Number(normLat);
    const lng = Number(normLng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      const err = new Error('Coordinates out of range: lat must be [-90, 90] and lng must be [-180, 180].');
      err.statusCode = 400;
      throw err;
    }

    let radiusMeters = 5000;
    if (normRadius !== undefined && normRadius !== null && normRadius !== '') {
      const parsedRadius = Number(normRadius);
      if (!Number.isFinite(parsedRadius)) {
        const err = new Error('Invalid "radius" parameter.');
        err.statusCode = 400;
        throw err;
      }
      radiusMeters = Math.min(15000, Math.max(500, Math.round(parsedRadius)));
    }

    const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${radiusMeters}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      const err = new Error('Fetch implementation unavailable for safe places lookup.');
      err.statusCode = 502;
      throw err;
    }

    const query = buildOverpassQuery(lat, lng, radiusMeters);
    let places = [];
    let source = '';
    let anySourceSucceeded = false;

    try {
      const elements = await queryOverpass(fetchFn, OVERPASS_PRIMARY_URL, query, 3500);
      anySourceSucceeded = true;
      places = dedupeAndSortPlaces(normalizeOverpassElements(elements, lat, lng), radiusMeters);
      source = 'openstreetmap_overpass';
    } catch {
      // Try Overpass mirror
    }

    if (!places.length) {
      try {
        const elements = await queryOverpass(fetchFn, OVERPASS_MIRROR_URL, query, 2500);
        anySourceSucceeded = true;
        const mirrorPlaces = dedupeAndSortPlaces(normalizeOverpassElements(elements, lat, lng), radiusMeters);
        if (mirrorPlaces.length) {
          places = mirrorPlaces;
          source = 'openstreetmap_overpass_mirror';
        } else if (!source) {
          source = 'openstreetmap_overpass_mirror';
        }
      } catch {
        // Fallback to Nominatim
      }
    }

    if (!places.length) {
      try {
        const nominatimRaw = await queryNominatim(fetchFn, lat, lng, radiusMeters);
        anySourceSucceeded = true;
        const nominatimPlaces = dedupeAndSortPlaces(nominatimRaw, radiusMeters);
        if (nominatimPlaces.length || !source) {
          places = nominatimPlaces;
          source = 'openstreetmap_nominatim';
        }
      } catch {
        // All lookups failed
      }
    }

    if (!anySourceSucceeded) {
      const err = new Error('Unable to reach OpenStreetMap safe places services right now.');
      err.statusCode = 502;
      throw err;
    }

    const response = {
      ok: true,
      source: source || 'openstreetmap_overpass',
      center: { lat, lng },
      radiusMeters,
      places
    };

    if (cache.size >= 500) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(cacheKey, {
      expiresAt: Date.now() + cacheTtlMs,
      value: response
    });

    return response;
  };
}

export const lookupSafePlaces = createSafePlacesLookup();
