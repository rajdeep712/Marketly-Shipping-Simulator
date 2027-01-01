const DAY_MS = 86_400_000;
const PUBLIC_OSRM = 'https://router.project-osrm.org';
const DEFAULT_TIMEOUT_MS = 4500;

const northeast = /^(Assam|Arunachal Pradesh|Manipur|Meghalaya|Mizoram|Nagaland|Tripura)$/i;
const southNortheast = /^(Tripura|Mizoram)$/i;
const silchar = { latitude: 24.8333, longitude: 92.7789 };
const guwahati = { latitude: 26.154, longitude: 91.669 };
const siliguri = { latitude: 26.725, longitude: 88.401 };

function roadWaypoints(from, to) {
  const leavesNortheast = northeast.test(from.state);
  if (leavesNortheast === northeast.test(to.state)) return [from, to];
  const northeastEnd = leavesNortheast ? from : to;
  // Route mainland traffic through the Indian corridor instead of OSRM's possible Bangladesh shortcut.
  const via = southNortheast.test(northeastEnd.state) ? [silchar, guwahati, siliguri] : [siliguri];
  return [from, ...(leavesNortheast ? via : via.reverse()), to];
}

export function createRoadDistance({
  baseUrl = process.env.OSRM_BASE_URL || PUBLIC_OSRM,
  fetchRoute = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  includeGeometry = false
} = {}) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('OSRM_BASE_URL must be an HTTP(S) URL without credentials, a query string, or a fragment.');
  }
  const prefix = base.href.replace(/\/$/, '');
  const cache = new Map();
  const pending = new Map();
  const isPublic = base.hostname === 'router.project-osrm.org' || base.hostname === 'routing.openstreetmap.de';
  let nextPublicRequest = 0;
  let unavailableUntil = 0;

  async function fetchDistance(from, to) {
    if (isPublic) {
      const now = Date.now();
      const startAt = Math.max(now, nextPublicRequest);
      if (startAt - now > 5000) return { reason: 'ROUTING_UNAVAILABLE' };
      nextPublicRequest = startAt + 1050;
      if (startAt > now) await new Promise(resolve => setTimeout(resolve, startAt - now));
    }
    try {
      const pair = roadWaypoints(from, to).map(({ longitude, latitude }) => longitude + ',' + latitude).join(';');
      const response = await fetchRoute(prefix + '/route/v1/driving/' + pair + (includeGeometry ? '?overview=full&geometries=geojson&steps=false' : '?overview=false&steps=false'), {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': 'Marketly Shipping Simulator (non-commercial demo)' }
      });
      if (response.status !== 400 && !response.ok) {
        await response.body?.cancel();
        return { reason: 'ROUTING_UNAVAILABLE' };
      }
      const body = await response.json();
      if (body.code === 'NoRoute' || body.code === 'NoSegment') return { reason: 'NO_ROAD_ROUTE' };
      const distance = body.routes?.[0]?.distance;
      if (!response.ok || body.code !== 'Ok' || !Number.isFinite(distance) || distance < 0) {
        return { reason: 'ROUTING_UNAVAILABLE' };
      }
      return { km: distance / 1000, ...(includeGeometry ? { coordinates: body.routes[0].geometry?.coordinates } : {}) };
    } catch {
      return { reason: 'ROUTING_UNAVAILABLE' };
    }
  }

  return async function roadDistance(from, to) {
    if (from.pin === to.pin) return { km: 0 };
    const key = from.pin + ':' + to.pin;
    const record = cache.get(key);
    if (record?.expiresAt > Date.now()) return record.result;
    if (pending.has(key)) return pending.get(key);
    if (unavailableUntil > Date.now()) return { reason: 'ROUTING_UNAVAILABLE' };
    const request = fetchDistance(from, to).then(result => {
      if (result.reason === 'ROUTING_UNAVAILABLE') unavailableUntil = Date.now() + 5000;
      else {
        cache.delete(key);
        if (cache.size >= 1000) cache.delete(cache.keys().next().value);
        cache.set(key, { result, expiresAt: Date.now() + DAY_MS });
      }
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}
