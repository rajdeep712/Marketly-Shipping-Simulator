import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lane } from '../src/lanes.mjs';
import { trackedPlan, trackingStops } from '../src/tracking.mjs';

test('surface checkpoints follow the road geometry and express uses airport gateways', async () => {
  const route = lane('560001', '400001');
  const stops = await trackingStops(route, 'standard', async () => ({
    coordinates: [[77.10, 13.34], [76.40, 14.23], [75.12, 15.36], [74.50, 15.85], [74.24, 16.70], [73.86, 18.52]],
  }));
  assert.deepEqual(stops.intermediate.slice(0, 3), ['Tumakuru, Karnataka', 'Chitradurga, Karnataka', 'Hubballi, Karnataka']);
  assert.equal(stops.mother, 'Pune, Maharashtra');
  const express = await trackingStops(route, 'express');
  assert.deepEqual(express.intermediate, ['Bengaluru airport, Karnataka']);
  assert.equal(express.mother, 'Mumbai airport, Maharashtra');
  const pickupAt = Date.parse('2027-01-04T05:00:00Z');
  const rate = { promiseAt: '2027-01-08T14:00:00Z' };
  const { timeline } = trackedPlan({ ...route, pickupAt }, rate, 'real-time', pickupAt, 'on-time', stops);
  assert.equal(timeline.at(-1).status, 'OUT_FOR_DELIVERY');
  assert.equal(timeline.at(-1).time.toISOString().slice(0, 10), '2027-01-08');
  for (let i = 1; i < timeline.length; i++) assert.ok(timeline[i].time > timeline[i - 1].time);
});
