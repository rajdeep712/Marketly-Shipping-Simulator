import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { randomInt } from 'node:crypto';
import { createRoadDistance } from './road-distance.mjs';
import { dispatchCalendar, deliveryDay, deliveryEstimate } from './delivery-estimate.mjs';

const raw = await readFile(new URL('../data/pincodes.json.gz', import.meta.url));
const directory = JSON.parse(gunzipSync(raw));
export const directorySize = Object.keys(directory).length;

const regions = [
  ['DEL', 'Delhi NCR · Bilaspur', 28.32, 76.91, ['DELHI', 'HARYANA', 'PUNJAB', 'CHANDIGARH', 'HIMACHAL PRADESH', 'JAMMU AND KASHMIR', 'LADAKH', 'UTTARAKHAND']],
  ['JAI', 'Jaipur · Sitapura', 26.78, 75.83, ['RAJASTHAN']],
  ['AMD', 'Ahmedabad · Aslali', 22.93, 72.59, ['GUJARAT', 'THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU', 'DADRA AND NAGAR HAVELI AND DAMAN AND DIU', 'DAMAN AND DIU', 'DADRA AND NAGAR HAVELI']],
  ['BOM', 'Mumbai · Bhiwandi', 19.28, 73.05, ['MAHARASHTRA', 'GOA']],
  ['IDR', 'Indore · Pithampur', 22.62, 75.68, ['MADHYA PRADESH']],
  ['LKO', 'Lucknow · Transport Nagar', 26.77, 80.92, ['UTTAR PRADESH']],
  ['PAT', 'Patna · Fatuha', 25.51, 85.31, ['BIHAR']],
  ['RPR', 'Raipur · Urla', 21.32, 81.61, ['CHHATTISGARH']],
  ['CCU', 'Kolkata · Dankuni', 22.70, 88.29, ['WEST BENGAL', 'JHARKHAND', 'SIKKIM', 'ANDAMAN AND NICOBAR ISLANDS']],
  ['BBI', 'Bhubaneswar · Mancheswar', 20.32, 85.86, ['ODISHA']],
  ['GAU', 'Guwahati · Amingaon', 26.18, 91.69, ['ASSAM', 'MEGHALAYA', 'MANIPUR', 'TRIPURA', 'MIZORAM', 'NAGALAND', 'ARUNACHAL PRADESH']],
  ['HYD', 'Hyderabad · Shamshabad', 17.26, 78.39, ['TELANGANA', 'ANDHRA PRADESH']],
  ['BLR', 'Bengaluru · Nelamangala', 13.10, 77.40, ['KARNATAKA']],
  ['MAA', 'Chennai · Sriperumbudur', 12.97, 79.94, ['TAMIL NADU', 'PUDUCHERRY', 'PONDICHERRY']],
  ['COK', 'Kochi · Kalamassery', 10.05, 76.32, ['KERALA', 'LAKSHADWEEP']]
];

function titleCase(value) {
  return value.toLowerCase().replace(/\b[a-z]/g, letter => letter.toUpperCase());
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function pincode(value) {
  if (typeof value !== 'string' || !/^[1-8]\d{5}$/.test(value) || !Object.hasOwn(directory, value)) {
    throw new HttpError(422, 'Enter a valid six-digit Indian postal PIN.');
  }
  const [district, state, delivery, latitude, longitude] = directory[value];
  const region = regions.find(entry => entry[4].includes(state.replaceAll('&', 'AND')));
  return { pin: value, district: titleCase(district), state: titleCase(state), delivery, latitude: latitude ?? null, longitude: longitude ?? null, region };
}

const lookupRoad = createRoadDistance();
const singleAirportSmallStates = new Set(['Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Sikkim', 'Tripura']);

export function lane(originPin, destinationPin) {
  const from = pincode(originPin);
  const to = pincode(destinationPin);
  if (!from.region || !to.region || !from.delivery || !to.delivery) {
    throw new HttpError(422, 'This PIN pair is outside the simulated courier service area.');
  }
  return {
    from, to,
    local: from.district === to.district && from.state === to.state,
    sameRegion: from.region === to.region
  };
}

export function airDistance(from, to) {
  const radians = Math.PI / 180;
  const latitude = (to.latitude - from.latitude) * radians;
  const longitude = (to.longitude - from.longitude) * radians;
  const h = Math.sin(latitude / 2) ** 2
    + Math.cos(from.latitude * radians) * Math.cos(to.latitude * radians) * Math.sin(longitude / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(h, 1)));
}

export async function quote(input, now = Date.now(), { service, roadDistance = lookupRoad, knownRoadKm } = {}) {
  const route = lane(input.originPin, input.destinationPin);
  const { from, to } = route;
  if ([from.latitude, from.longitude, to.latitude, to.longitude].some(value => !Number.isFinite(value))) {
    throw new HttpError(422, 'Postal coordinates are missing for one of these PIN codes.');
  }
  const { weightGrams, lengthCm, widthCm, heightCm } = input;
  const dimensions = [lengthCm, widthCm, heightCm];
  const measured = dimensions.some(n => n !== undefined && n !== null && n !== "");
  if (!Number.isFinite(weightGrams) || weightGrams <= 0 || weightGrams > 30000) {
    throw new HttpError(422, "Weight is required and must be greater than zero and at most 30 kg.");
  }
  if (measured && !dimensions.every(n => Number.isFinite(n) && n > 0 && n <= 120)) {
    throw new HttpError(422, "Enter all three dimensions when providing parcel measurements.");
  }
  const volumetricGrams = measured ? lengthCm * widthCm * heightCm / 5 : 0;
  const chargeableGrams = Math.ceil(Math.max(weightGrams, volumetricGrams) / 500) * 500;
  if (chargeableGrams > 30000) throw new HttpError(422, 'Chargeable weight exceeds 30 kg.');


  const standardOnly = from.state === to.state && singleAirportSmallStates.has(from.state);
  const expressUnavailable = 'Only Standard is offered for shipments within ' + from.state + '.';
  if (standardOnly && service === 'express') throw new HttpError(422, expressUnavailable);

  const calendar = dispatchCalendar(now);
  const airKm = airDistance(from, to);
  const rates = [];
  const unavailableServices = [];
  if (service !== 'express') {
    const road = Number.isFinite(knownRoadKm) ? { km: knownRoadKm } : await roadDistance(from, to);
    if (Number.isFinite(road.km)) addRate('standard', road.km, 'osrm', 3900, 2, 2000);
    else {
      const noRoute = road.reason === 'NO_ROAD_ROUTE';
      const message = noRoute ? 'No drivable route is available for this PIN pair.' : 'Road routing is temporarily unavailable.';
      if (service === 'standard') throw new HttpError(noRoute ? 422 : 503, message);
      unavailableServices.push({ service: 'standard', code: road.reason, message });
    }
  }
  if (service !== 'standard') {
    if (standardOnly) unavailableServices.push({ service: 'express', code: 'STANDARD_ONLY_LANE', message: expressUnavailable });
    else addRate('express', airKm, 'haversine', 6900, 3.5, 3500);
  }

  function addRate(service, km, distanceSource, basePaise, paisePerKm, additionalSlabPaise) {
    const distanceSurchargePaise = Math.round(km * paisePerKm);
    const weightSurchargePaise = (chargeableGrams / 500 - 1) * additionalSlabPaise;
    const estimate = deliveryEstimate(service, km, from, to, calendar);
    rates.push({
      service,
      amountPaise: basePaise + distanceSurchargePaise + weightSurchargePaise,
      distanceKm: Math.round(km * 1000) / 1000,
      distanceSource,
      priceBreakdown: { basePaise, distanceSurchargePaise, weightSurchargePaise },
      deliveryEstimate: estimate,
      businessDays: estimate.maxDays,
      promiseAt: estimate.latestAt
    });
  }

  return { ...route, chargeableGrams, pickupAt: calendar.pickupAt, rates, unavailableServices };
}

export function plan(route, rate, mode, now, outcome = 'typical') {
  const { from, to, local, sameRegion, pickupAt } = route;
  const origin = from.district + ', ' + from.state;
  const destination = to.district + ', ' + to.state;
  const steps = [
    ['PICKED_UP', origin],
    ['ORIGIN_HUB', local ? origin : from.region[1]]
  ];
  if (!sameRegion) steps.push(['LINEHAUL', from.region[0] + ' → ' + to.region[0]], ['MOTHER_HUB', to.region[1]]);
  if (!local) steps.push(['DESTINATION_HUB', destination]);
  steps.push(['OUT_FOR_DELIVERY', destination]);

  const draw = randomInt(100);
  const delay = outcome === 'late' ? 1 : outcome === 'on-time' ? 0 : outcome === 'early' ? -2
    : draw < 35 ? -2 : draw < 70 ? -1 : draw < 95 ? 0 : 1;
  const promisedAt = Date.parse(rate.promiseAt);
  const promiseAnchor = Number.isFinite(promisedAt) ? promisedAt : pickupAt;
  const earliestFromPickup = deliveryDay(pickupAt, rate.deliveryEstimate?.transitDays?.min ?? 1, 9);
  const baseDate = Math.max(deliveryDay(promiseAnchor, 0, 9), earliestFromPickup);
  const deliveryAt = Math.max(earliestFromPickup, deliveryDay(baseDate, delay, 9));
  const useDemoClock = mode === 'demo';
  const timeline = steps.map(([status, location], index) => {
    const portion = index / (steps.length - 1);
    return {
      status, location,
      time: new Date(useDemoClock ? now + (index + 1) * 3500
        : pickupAt + Math.round((deliveryAt - pickupAt) * portion))
    };
  });
  return { timeline, eta: new Date(useDemoClock ? timeline.at(-1).time.getTime() + 120000 : deliveryDay(deliveryAt, 0, 21)) };
}
