const IST_MS = 19_800_000;
const DAY_MS = 86_400_000;
const CUTOFF = 14;
const metroPrefixes = ['110', '400', '560', '500', '600', '700', '411', '380'];
const tier2Prefixes = ['781', '302', '226', '395', '800', '452', '682', '160', '751', '208', '440', '641', '530', '695', '575', '734'];
const metroDistrict = /^(New Delhi|Delhi|Mumbai|Bengaluru Urban|Bangalore Urban|Hyderabad|Chennai|Kolkata|Pune|Ahmedabad)$/i;
const airportDistrict = /^(Kamrup Metro(?:politan)?|Guwahati|Jaipur|Lucknow|Surat|Patna|Indore|Ernakulam|Chandigarh|Khordha|Bhubaneswar|Kanpur Nagar|Nagpur|Coimbatore|Visakhapatnam|Thiruvananthapuram|Dakshina Kannada|Siliguri)$/i;
const remote = /^(Assam|Tripura|Mizoram|Manipur|Nagaland|Arunachal Pradesh|Meghalaya|Sikkim|Jammu and Kashmir|Ladakh|Himachal Pradesh|Andaman and Nicobar Islands|Lakshadweep)$/i;
const fixedHolidays = new Set(['01-26', '08-15', '10-02']);
const additionalHolidays = new Set((process.env.INDIA_HOLIDAYS || '').split(',').map(date => date.trim()).filter(Boolean));

export function hubTier(place) {
  if (metroPrefixes.some(prefix => place.pin.startsWith(prefix)) || metroDistrict.test(place.district)) return 'metro';
  if (tier2Prefixes.some(prefix => place.pin.startsWith(prefix)) || airportDistrict.test(place.district)) return 'tier2';
  return remote.test(place.state.replaceAll('&', 'and')) ? 'remote' : 'non-metro';
}

function instant(day, offset, hour) {
  const result = new Date(day);
  result.setUTCDate(result.getUTCDate() + offset);
  result.setUTCHours(hour, 0, 0, 0);
  return result.getTime() - IST_MS;
}

function holiday(day) {
  const iso = day.toISOString().slice(0, 10);
  return fixedHolidays.has(iso.slice(5)) || additionalHolidays.has(iso);
}

function onOperatingDate(day, offset, hour) {
  let date = new Date(instant(day, offset, hour) + IST_MS);
  while (date.getUTCDay() === 0 || holiday(date)) date = new Date(date.getTime() + DAY_MS);
  return date.getTime() - IST_MS;
}

export function dispatchCalendar(now) {
  const day = new Date(now + IST_MS);
  const tomorrow = new Date(day.getTime() + DAY_MS);
  const late = day.getUTCHours() >= CUTOFF;
  const handlingDays = late || day.getUTCDay() === 0 || holiday(day) ? 1 : 0;
  const calendarBufferDays = (day.getUTCDay() === 6 && day.getUTCHours() >= 17) || holiday(tomorrow) ? 1 : 0;
  const pickupAt = onOperatingDate(day, handlingDays + calendarBufferDays, 17);
  return { day, handlingDays, calendarBufferDays, pickupAt };
}

const landBands = [
  [150, 1, [1, 2], [2, 2], [2, 3]],
  [500, 2, [2, 3], [3, 4], [4, 5]],
  [1200, 3, [3, 4], [4, 5], [5, 7]],
  [2000, 4, [4, 5], [5, 7], [7, 8]],
  [Infinity, 5, [5, 6], [6, 8], [8, 10]]
];

function transit(service, km, originTier, destinationTier) {
  const tiers = [originTier, destinationTier];
  const hasRemote = tiers.includes('remote');
  const metros = tiers.filter(tier => tier === 'metro').length;
  if (service === 'standard') {
    const [, minimumTransitDays, metro, regional, remoteRange] = landBands.find(([limit]) => km <= limit);
    const [min, max] = hasRemote ? remoteRange : metros === 2 ? metro : regional;
    return { minimumTransitDays, min, max };
  }
  if (hasRemote) return { minimumTransitDays: 1, min: 3, max: 4 };
  if (metros === 2) return { minimumTransitDays: 1, min: 1, max: 2 };
  if (metros === 1 && tiers.includes('tier2')) return { minimumTransitDays: 1, min: 2, max: km < 1000 ? 2 : 3 };
  return { minimumTransitDays: 1, min: 3, max: 3 };
}

export function deliveryEstimate(service, km, from, to, calendar) {
  const originTier = hubTier(from);
  const destinationTier = hubTier(to);
  const { minimumTransitDays, min, max } = transit(service, km, originTier, destinationTier);
  const { day, handlingDays, calendarBufferDays } = calendar;
  const pickupDay = new Date(calendar.pickupAt + IST_MS);
  const pickupOffset = Math.round((Date.UTC(pickupDay.getUTCFullYear(), pickupDay.getUTCMonth(), pickupDay.getUTCDate())
    - Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate())) / DAY_MS);
  const earliest = onOperatingDate(day, pickupOffset + min, 21);
  const nominalLatest = onOperatingDate(day, pickupOffset + Math.max(max, min + 1), 21);
  const latest = nominalLatest === earliest ? deliveryDay(earliest, 1, 21) : nominalLatest;
  const dayOffset = date => Math.round((instant(new Date(date + IST_MS), 0, 0) - instant(day, 0, 0)) / DAY_MS);
  return {
    originTier, destinationTier, handlingDays, calendarBufferDays,
    baseTransitDays: minimumTransitDays,
    lastMileDays: { min: min - minimumTransitDays, max: max - minimumTransitDays },
    transitDays: { min, max: Math.max(max, min + 1) },
    minDays: dayOffset(earliest), maxDays: dayOffset(latest),
    earliestAt: new Date(earliest).toISOString(), latestAt: new Date(latest).toISOString()
  };
}

export function deliveryDay(pickupAt, offset, hour) {
  return onOperatingDate(new Date(pickupAt + IST_MS), offset, hour);
}
