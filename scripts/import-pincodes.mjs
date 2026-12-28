import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { parse } from 'csv-parse/sync';

const path = process.argv[2];
if (!path) throw new Error('Usage: npm run import:pincodes -- path-to-directory.csv');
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
  const postOffice = row.officename || row.office || '';
  const rank = (delivery ? 2 : 0) + (/\bH\s*\.?\s*O\.?$/i.test(postOffice) ? 1 : 0);
  if ((pins.get(pincode)?.rank ?? -1) < rank) {
    pins.set(pincode, { district, state, delivery, rank });
  }
}
if (pins.size < 15000) throw new Error('Expected a nationwide CSV with at least 15,000 pincodes.');
const compact = Object.fromEntries([...pins].sort(([a], [b]) => a.localeCompare(b))
  .map(([pin, row]) => [pin, [row.district, row.state, row.delivery]]));
await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(new URL('../data/pincodes.json.gz', import.meta.url), gzipSync(JSON.stringify(compact)));
console.log('Imported ' + pins.size + ' distinct pincodes.');
