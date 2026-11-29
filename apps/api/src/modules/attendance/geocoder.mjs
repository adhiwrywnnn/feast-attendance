/** Google Maps reverse-geocoding adapter.
 *
 * The API key is a Worker secret and is never returned or logged. The adapter
 * returns only a short display label for the UI; precise coordinates and the
 * provider response are intentionally not persisted here.
 */

const GOOGLE_ENDPOINT = 'https://maps.googleapis.com/maps/api/geocode/json';
const DEFAULT_TIMEOUT_MS = 4_000;

function validCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90
      || !Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

function labelFromResult(result) {
  const components = Array.isArray(result?.address_components) ? result.address_components : [];
  const preferredTypes = [
    'locality', 'administrative_area_level_2', 'administrative_area_level_1',
    'sublocality', 'postal_town',
  ];
  for (const type of preferredTypes) {
    const component = components.find((item) => Array.isArray(item?.types) && item.types.includes(type));
    if (component?.long_name) return String(component.long_name).slice(0, 80);
  }
  const formatted = String(result?.formatted_address || '').trim();
  return formatted ? formatted.slice(0, 120) : 'Luar Area';
}

export function googleMapsUrl(latitude, longitude, apiKey) {
  const coords = validCoordinates(latitude, longitude);
  const key = String(apiKey || '').trim();
  if (!coords || !key) return null;
  const params = new URLSearchParams({
    latlng: `${coords.lat},${coords.lng}`,
    key,
    language: 'id',
  });
  return `${GOOGLE_ENDPOINT}?${params.toString()}`;
}

export async function reverseGeocodeGoogle({
  latitude,
  longitude,
  apiKey,
  fetcher = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const url = googleMapsUrl(latitude, longitude, apiKey);
  if (!url) return { ok: false, reason: 'configuration_or_coordinates' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(250, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response?.ok) return { ok: false, reason: 'provider_http_error' };
    const body = await response.json();
    if (body?.status !== 'OK' || !Array.isArray(body.results) || body.results.length === 0) {
      return { ok: false, reason: String(body?.status || 'provider_no_result').toLowerCase() };
    }
    return { ok: true, label: labelFromResult(body.results[0]) };
  } catch (error) {
    return { ok: false, reason: error?.name === 'AbortError' ? 'provider_timeout' : 'provider_unavailable' };
  } finally {
    clearTimeout(timer);
  }
}
