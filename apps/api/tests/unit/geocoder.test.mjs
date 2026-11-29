import test from 'node:test';
import assert from 'node:assert/strict';

import { googleMapsUrl, reverseGeocodeGoogle } from '../../src/modules/attendance/geocoder.mjs';

test('Google Maps URL is built only with validated coordinates and a secret key', () => {
  const url = googleMapsUrl('-8.83', '115.08', 'secret-key');
  assert.match(url, /^https:\/\/maps\.googleapis\.com\/maps\/api\/geocode\/json\?/);
  assert.match(url, /latlng=-8\.83%2C115\.08/);
  assert.match(url, /key=secret-key/);
  assert.equal(googleMapsUrl('bad', '115.08', 'secret-key'), null);
  assert.equal(googleMapsUrl('-8.83', '115.08', ''), null);
});

test('reverse geocode returns a safe label and never returns provider coordinates', async () => {
  const result = await reverseGeocodeGoogle({
    latitude: -8.83,
    longitude: 115.08,
    apiKey: 'secret-key',
    fetcher: async () => new Response(JSON.stringify({
      status: 'OK',
      results: [{
        formatted_address: 'Jalan Example 1, Badung, Bali',
        geometry: { location: { lat: -8.83, lng: 115.08 } },
        address_components: [{ long_name: 'Badung', types: ['administrative_area_level_2'] }],
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.deepEqual(result, { ok: true, label: 'Badung' });
  assert.equal(Object.hasOwn(result, 'lat'), false);
});

test('provider failures are converted to a safe fallback reason', async () => {
  const result = await reverseGeocodeGoogle({
    latitude: -8.83,
    longitude: 115.08,
    apiKey: 'secret-key',
    fetcher: async () => new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] }), { status: 200 }),
  });
  assert.deepEqual(result, { ok: false, reason: 'zero_results' });
});
