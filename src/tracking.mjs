import { airDistance, plan } from './lanes.mjs';
import { createRoadDistance } from './road-distance.mjs';

const roadGeometry = createRoadDistance({ includeGeometry: true });
const city = ([label, latitude, longitude]) => ({ label, latitude, longitude });
const roadCities = [
  ['Hosur, Tamil Nadu', 12.74, 77.83], ['Krishnagiri, Tamil Nadu', 12.52, 78.21],
  ['Salem, Tamil Nadu', 11.66, 78.15], ['Dharmapuri, Tamil Nadu', 12.13, 78.16],
  ['Vellore, Tamil Nadu', 12.92, 79.13], ['Kanchipuram, Tamil Nadu', 12.83, 79.71],
  ['Coimbatore, Tamil Nadu', 11.02, 76.96], ['Palakkad, Kerala', 10.77, 76.65],
  ['Tumakuru, Karnataka', 13.34, 77.10], ['Chitradurga, Karnataka', 14.23, 76.40],
  ['Davangere, Karnataka', 14.47, 75.92], ['Hubballi, Karnataka', 15.36, 75.12],
  ['Belagavi, Karnataka', 15.85, 74.50], ['Kolhapur, Maharashtra', 16.70, 74.24],
  ['Satara, Maharashtra', 17.69, 73.99], ['Pune, Maharashtra', 18.52, 73.86],
  ['Nashik, Maharashtra', 19.99, 73.79], ['Dhule, Maharashtra', 20.90, 74.77],
  ['Surat, Gujarat', 21.17, 72.83], ['Bharuch, Gujarat', 21.70, 72.99],
  ['Vadodara, Gujarat', 22.31, 73.18], ['Ahmedabad, Gujarat', 23.02, 72.57],
  ['Udaipur, Rajasthan', 24.58, 73.71], ['Ajmer, Rajasthan', 26.45, 74.64],
  ['Jaipur, Rajasthan', 26.91, 75.79], ['Neemrana, Rajasthan', 27.99, 76.39],
  ['Anantapur, Andhra Pradesh', 14.68, 77.60], ['Kurnool, Andhra Pradesh', 15.83, 78.04],
  ['Mahbubnagar, Telangana', 16.74, 78.00], ['Hyderabad, Telangana', 17.39, 78.49],
  ['Adilabad, Telangana', 19.67, 78.53], ['Nagpur, Maharashtra', 21.15, 79.08],
  ['Seoni, Madhya Pradesh', 22.09, 79.55], ['Sagar, Madhya Pradesh', 23.84, 78.74],
  ['Lalitpur, Uttar Pradesh', 24.69, 78.42], ['Jhansi, Uttar Pradesh', 25.45, 78.57],
  ['Gwalior, Madhya Pradesh', 26.22, 78.18], ['Agra, Uttar Pradesh', 27.18, 78.01],
  ['Mathura, Uttar Pradesh', 27.49, 77.67], ['Kanpur, Uttar Pradesh', 26.45, 80.33],
  ['Prayagraj, Uttar Pradesh', 25.44, 81.85], ['Varanasi, Uttar Pradesh', 25.32, 82.97],
  ['Sasaram, Bihar', 24.95, 84.03], ['Dhanbad, Jharkhand', 23.80, 86.43],
  ['Asansol, West Bengal', 23.68, 86.95], ['Durgapur, West Bengal', 23.55, 87.32],
  ['Siliguri, West Bengal', 26.73, 88.40], ['Guwahati, Assam', 26.15, 91.67],
  ['Silchar, Assam', 24.83, 92.78],
].map(city);
const airports = [
  ['Delhi airport, Delhi', 28.56, 77.10], ['Mumbai airport, Maharashtra', 19.09, 72.87],
  ['Bengaluru airport, Karnataka', 13.20, 77.71], ['Hyderabad airport, Telangana', 17.23, 78.43],
  ['Chennai airport, Tamil Nadu', 12.99, 80.17], ['Kolkata airport, West Bengal', 22.65, 88.45],
  ['Ahmedabad airport, Gujarat', 23.07, 72.63], ['Pune airport, Maharashtra', 18.58, 73.92],
  ['Kochi airport, Kerala', 10.15, 76.39], ['Guwahati airport, Assam', 26.11, 91.59],
  ['Bhubaneswar airport, Odisha', 20.25, 85.82], ['Lucknow airport, Uttar Pradesh', 26.76, 80.89],
  ['Agartala airport, Tripura', 23.89, 91.24], ['Patna airport, Bihar', 25.59, 85.09],
  ['Port Blair airport, Andaman and Nicobar Islands', 11.64, 92.73],
].map(city);

const nearestAirport = point => airports.reduce((best, item) =>
  airDistance(point, item) < airDistance(point, best) ? item : best);

export async function trackingStops(route, service, getRoad = roadGeometry) {
  const { from, to, local } = route;
  const name = point => point.district + ', ' + point.state;
  const origin = name(from), destination = name(to);
  if (local) return { origin, intermediate: [], mother: destination, destination };
  if (service === 'express') {
    const departure = nearestAirport(from), arrival = nearestAirport(to);
    return { origin, intermediate: departure.label !== arrival.label ? [departure.label] : [],
      mother: arrival.label, destination };
  }
  const { coordinates } = await getRoad(from, to);
  const track = Array.isArray(coordinates) ? coordinates : [];
  // Match catalogue cities to the route in travel order, without inventing stops if routing is unavailable.
  const stride = Math.max(1, Math.ceil(track.length / 2500));
  const routePoints = track.filter((_, index) => index % stride === 0)
    .map(([longitude, latitude]) => ({ longitude, latitude }));
  const matches = roadCities.flatMap(point => {
    if (airDistance(from, point) < 30 || airDistance(to, point) < 30) return [];
    let nearest = 18;
    let position = -1;
    routePoints.forEach((routePoint, index) => {
      const distance = airDistance(point, routePoint);
      if (distance < nearest) { nearest = distance; position = index; }
    });
    return position === -1 ? [] : [{ label: point.label, position, point }];
  }).sort((a, b) => a.position - b.position);
  const spaced = [];
  for (const stop of matches) {
    if (!spaced.length || airDistance(spaced.at(-1).point, stop.point) >= 70) spaced.push(stop);
  }
  const chosen = spaced.length <= 8 ? spaced : Array.from({ length: 8 },
    (_, index) => spaced[Math.round(index * (spaced.length - 1) / 7)]);
  return { origin, intermediate: chosen.slice(0, -1).map(stop => stop.label),
    mother: chosen.at(-1)?.label ?? destination, destination };
}

export function trackedPlan(route, rate, mode, now, outcome, stops) {
  const { timeline: previous, eta } = plan(route, rate, mode, now, outcome);
  const departure = route.pickupAt;
  const originalEnd = previous.at(-1).time.getTime();
  const end = mode === 'demo' ? Math.max(originalEnd, departure + 22000) : originalEnd;
  const checkpoints = [['ORIGIN_HUB', stops.origin, 'ARRIVED', 0.04], ['ORIGIN_HUB', stops.origin, 'DISPATCHED', 0.12],
    ['IN_TRANSIT', stops.origin, 'EN_ROUTE', 0.13]];
  const stopsCount = stops.intermediate.length;
  stops.intermediate.forEach((location, index) => {
    const start = 0.16 + index * 0.46 / stopsCount;
    checkpoints.push(['IN_TRANSIT', location, 'ARRIVED', start],
      ['IN_TRANSIT', location, 'DISPATCHED', start + 0.15 / stopsCount]);
  });
  checkpoints.push(['MOTHER_HUB', stops.mother, 'ARRIVED', 0.68], ['MOTHER_HUB', stops.mother, 'DISPATCHED', 0.77],
    ['DESTINATION_HUB', stops.destination, 'ARRIVED', 0.83], ['DESTINATION_HUB', stops.destination, 'DISPATCHED', 0.94],
    ['OUT_FOR_DELIVERY', stops.destination, null, 1]);
  const timeline = [{ status: 'PICKED_UP', location: stops.origin, time: new Date(departure) },
    ...checkpoints.map(([status, location, activity, portion]) =>
      ({ status, location, activity, time: new Date(departure + Math.round((end - departure) * portion)) }))];
  return { timeline, eta: mode === 'demo' ? new Date(end + 120000) : eta };
}
