import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { parse } from 'csv-parse/sync';

const [path, geoNamesPath] = process.argv.slice(2);
if (!path) throw new Error('Usage: npm run import:pincodes -- path-to-directory.csv [GeoNames-IN.txt]');
const rows = parse(await readFile(path, 'utf8'), {
  bom: true, columns: headers => headers.map(h => h.toLowerCase().replace(/[^a-z]/g, '')),
  skip_empty_lines: true, relax_column_count: true, trim: true
});
const pins = new Map();
const clean = value => value?.trim().replace(/\s+/g, ' ').toUpperCase();
for (const row of rows) {
  const { pincode } = row;
  const district = clean(row.districtname || row.district);
  const state = clean(row.statename || row.state);
  if (!/^[1-8]\d{5}$/.test(pincode) || !district || !state || district === 'NA' || state === 'NA') continue;
  const delivery = /^delivery$/i.test(row.delivery || row.deliverystatus || '');
  const latitude = Number(row.latitude);
  const longitude = Number(row.longitude);
  const coordinates = latitude >= 6 && latitude <= 38 && longitude >= 68 && longitude <= 98
    ? [Number(latitude.toFixed(6)), Number(longitude.toFixed(6))] : null;
  const postOffice = row.officename || row.office || '';
  const rank = (delivery ? 2 : 0) + (/\bH\s*\.?\s*O\.?$/i.test(postOffice) ? 1 : 0);
  if ((pins.get(pincode)?.rank ?? -1) < rank) {
    pins.set(pincode, { district, state, delivery, rank, coordinates: coordinates || pins.get(pincode)?.coordinates });
  } else if (coordinates && !pins.get(pincode).coordinates) {
    pins.get(pincode).coordinates = coordinates;
  }
}
if (pins.size < 15000) throw new Error('Expected a nationwide CSV with at least 15,000 pincodes.');
if (geoNamesPath) {
  const geoNames = await readFile(geoNamesPath, 'utf8');
  const fallback = new Map();
  const stateKey = state => clean(state)?.replaceAll('&', 'AND').replace(/[^A-Z]/g, '');
  for (const line of geoNames.split(/\r?\n/)) {
    const [country, pin, , state, , , , , , rawLat, rawLon, accuracy] = line.split('\t');
    const record = pins.get(pin);
    if (country !== 'IN' || !record || record.coordinates || stateKey(state) !== stateKey(record.state)) continue;
    const latitude = Number(rawLat);
    const longitude = Number(rawLon);
    if (!(latitude >= 6 && latitude <= 38 && longitude >= 68 && longitude <= 98)) continue;
    const rank = Number(accuracy) || 0;
    if ((fallback.get(pin)?.rank ?? -1) < rank) fallback.set(pin, { rank, coordinates: [latitude, longitude] });
  }
  for (const [pin, { coordinates }] of fallback) pins.get(pin).coordinates = coordinates;
}
// The mirror mislabels Agartala: https://westtripura.nic.in/public-utility/agartala-postal-ho/
const agartala = pins.get('799001');
if (agartala?.state === 'TELANGANA') Object.assign(agartala, { district: 'WEST TRIPURA', state: 'TRIPURA' });
const compact = Object.fromEntries([...pins].sort(([a], [b]) => a.localeCompare(b))
  .map(([pin, row]) => [pin, [row.district, row.state, row.delivery, ...(row.coordinates || [])]]));
await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(new URL('../data/pincodes.json.gz', import.meta.url), gzipSync(JSON.stringify(compact)));
console.log('Imported ' + pins.size + ' distinct pincodes, ' + [...pins.values()].filter(row => row.coordinates).length + ' with coordinates.');
