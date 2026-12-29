import assert from 'node:assert/strict';
import { test } from 'node:test';
import { airDistance, pincode, quote } from '../src/lanes.mjs';
import { createRoadDistance } from '../src/road-distance.mjs';

const metro = { originPin: '560001', destinationPin: '110001', weightGrams: 500 };
const monday = Date.parse('2026-12-28T13:59:00+05:30');
const roadDistance = async () => ({ km: 2029.0212 });

test('charges independently by OSRM and Haversine, including optional volumetric weight', async () => {
  const result = await quote({ ...metro, lengthCm: 30, widthCm: 20, heightCm: 10 }, monday, { roadDistance });
  const [standard, express] = result.rates;
  assert.equal(result.chargeableGrams, 1500);
  assert.equal(standard.distanceSource, 'osrm');
  assert.equal(standard.amountPaise, 3900 + Math.round(2029.0212 * 2) + 4000);
  assert.equal(standard.deliveryEstimate.baseTransitDays, 5);
  assert.equal(standard.deliveryEstimate.originTier, 'metro');
  assert.equal(express.distanceSource, 'haversine');
  const crowFlies = airDistance(pincode(metro.originPin), pincode(metro.destinationPin));
  assert.ok(crowFlies > 1700 && crowFlies < 1800);
  assert.equal(express.amountPaise, 6900 + Math.round(crowFlies * 3.5) + 7000);
  assert.equal(express.deliveryEstimate.maxDays, 2);
  assert.equal(express.promiseAt, express.deliveryEstimate.latestAt);

  const local = await quote({ ...metro, destinationPin: '560002' }, monday, { roadDistance: async () => ({ km: 4.8 }) });
  assert.equal(local.chargeableGrams, 500);
  assert.equal(local.rates[0].distanceKm, 4.8);
  assert.ok(local.rates[1].distanceKm > 0);
  const weightOnly = await quote({ ...metro, weightGrams: 501 }, monday, { roadDistance });
  assert.equal(weightOnly.chargeableGrams, 1000);
  await assert.rejects(quote({ ...metro, weightGrams: undefined }, monday, { roadDistance }), { status: 422 });
  await assert.rejects(quote({ ...metro, lengthCm: 30 }, monday, { roadDistance }), { status: 422 });
});

test('applies both endpoint tiers, the 2 PM cutoff, Saturday buffer and fixed holidays', async () => {
  const remoteLane = { ...metro, originPin: '799120', destinationPin: '395007' };
  const remote = await quote(remoteLane, monday, { roadDistance: async () => ({ km: 3100 }) });
  const standard = remote.rates[0].deliveryEstimate;
  assert.equal(standard.originTier, 'remote');
  assert.equal(standard.destinationTier, 'tier2');
  assert.equal(standard.transitDays.min, 8);
  assert.equal(remote.rates[1].deliveryEstimate.transitDays.max, 4);
  assert.equal(pincode('799120').district, 'Gomati');
  assert.equal(standard.handlingDays, 0);

  const late = await quote(remoteLane, monday + 60_000, { roadDistance });
  assert.equal(late.rates[0].deliveryEstimate.handlingDays, 1);
  assert.ok(late.rates[0].deliveryEstimate.earliestAt > standard.earliestAt);
  const saturday = await quote(metro, Date.parse('2027-01-02T18:00:00+05:30'), { roadDistance });
  assert.equal(saturday.rates[0].deliveryEstimate.calendarBufferDays, 1);
  const holiday = await quote(metro, Date.parse('2027-01-25T12:00:00+05:30'), { roadDistance });
  assert.equal(holiday.rates[0].deliveryEstimate.calendarBufferDays, 1);
  assert.equal(new Date(holiday.pickupAt).toISOString().slice(0, 10), '2027-01-27');
});

test('coalesces road queries and reports unavailable Standard while Express stays offline', async () => {
  let calls = 0;
  const lookup = createRoadDistance({
    baseUrl: 'http://route-test.local',
    fetchRoute: async url => {
      calls++;
      assert.match(url, /\/route\/v1\/driving\/77\.\d+,12\.\d+;77\.\d+,28\.\d+\?overview=false&steps=false$/);
      return Response.json({ code: 'Ok', routes: [{ distance: 2029021.2 }] });
    }
  });
  const two = await Promise.all([quote(metro, monday, { roadDistance: lookup }), quote(metro, monday, { roadDistance: lookup })]);
  assert.equal(calls, 1);
  assert.deepEqual(two[0].rates, two[1].rates);
  await quote(metro, monday, { roadDistance: lookup });
  assert.equal(calls, 1);

  const outage = async () => ({ reason: 'ROUTING_UNAVAILABLE' });
  const partial = await quote(metro, monday, { roadDistance: outage });
  assert.deepEqual(partial.rates.map(rate => rate.service), ['express']);
  assert.equal(partial.unavailableServices[0].code, 'ROUTING_UNAVAILABLE');
  await assert.rejects(quote(metro, monday, { service: 'standard', roadDistance: outage }), { status: 503 });

  const noRoute = createRoadDistance({
    baseUrl: 'http://route-test.local',
    fetchRoute: async () => Response.json({ code: 'NoRoute' }, { status: 400 })
  });
  await assert.rejects(quote(metro, monday, { service: 'standard', roadDistance: noRoute }), { status: 422 });
  const express = await quote(metro, monday, {
    service: 'express',
    roadDistance: async () => assert.fail('Express booking queried OSRM')
  });
  assert.deepEqual(express.rates.map(rate => rate.service), ['express']);
});

test('offers only Standard on eligible small-state lanes and rejects direct Express', async () => {
  const intrastate = { ...metro, originPin: '799120', destinationPin: '799001' };
  const quoteResult = await quote(intrastate, monday, { roadDistance });
  assert.deepEqual(quoteResult.rates.map(rate => rate.service), ['standard']);
  assert.equal(quoteResult.unavailableServices[0].code, 'STANDARD_ONLY_LANE');
  await assert.rejects(quote(intrastate, monday, {
    service: 'express',
    roadDistance: async () => assert.fail('An ineligible Express booking queried OSRM')
  }), { status: 422, message: /Only Standard/ });

  const outage = await quote(intrastate, monday, { roadDistance: async () => ({ reason: 'ROUTING_UNAVAILABLE' }) });
  assert.equal(outage.rates.length, 0);
  assert.deepEqual(outage.unavailableServices.map(option => option.code), ['ROUTING_UNAVAILABLE', 'STANDARD_ONLY_LANE']);

  const interstate = await quote({ ...intrastate, destinationPin: '395007' }, monday, { roadDistance });
  const largerState = await quote({ ...metro, destinationPin: '560002' }, monday, { roadDistance });
  for (const result of [interstate, largerState]) {
    assert.deepEqual(result.rates.map(rate => rate.service), ['standard', 'express']);
  }
});
