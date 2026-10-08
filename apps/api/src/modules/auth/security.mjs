/** Same-origin and CSRF guards for cookie-authenticated requests. */

import { getCookie, CSRF_COOKIE_NAME } from './session.mjs';

function safeEqual(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  const max = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let i = 0; i < max; i += 1) {
    difference |= (a.charCodeAt(i % (a.length || 1)) || 0)
      ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  }
  return difference === 0;
}

/** Reject an explicit cross-origin browser request. Non-browser clients may omit Origin. */
export function isSameOrigin(request) {
  const expected = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  if (origin && origin !== expected) return false;

  const referer = request.headers.get('referer');
  if (referer) {
    try {
      if (new URL(referer).origin !== expected) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Double-submit CSRF check. The session cookie is HttpOnly; the CSRF cookie is
 * intentionally readable by same-origin JavaScript and is never an auth token.
 */
export function hasValidCsrf(request) {
  const cookie = getCookie(request.headers.get('cookie'), CSRF_COOKIE_NAME);
  const header = request.headers.get('x-csrf-token');
  return Boolean(cookie && header && safeEqual(cookie, header));
}

export function securityFailure(request, { csrf = false } = {}) {
  if (!isSameOrigin(request)) return 'Permintaan lintas origin ditolak.';
  if (csrf && !hasValidCsrf(request)) return 'Token CSRF tidak valid.';
  return null;
}
