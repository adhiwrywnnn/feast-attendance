export const SESSION_COOKIE = 'feast_session';
export const CSRF_COOKIE = 'feast_csrf';
export const SESSION_TTL = 21600;

export function cookieValue(request, name) {
  const matches = (request.headers.get('cookie') || '').split(';')
    .map(part => part.trim()).filter(part => part.startsWith(name + '='));
  if (matches.length !== 1) return '';
  try { return decodeURIComponent(matches[0].slice(name.length + 1)); } catch { return ''; }
}

export function appendSessionCookies(headers, token, csrf, maxAge = SESSION_TTL) {
  headers.append('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
  headers.append('Set-Cookie', `${CSRF_COOKIE}=${encodeURIComponent(csrf)}; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
}

export function newCsrfToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
}

export function publicProfile(session) {
  return {
    username: String(session.username || ''),
    fullName: String(session.fullName || ''),
    role: String(session.role || ''),
    department: String(session.department || ''),
    employeeId: String(session.employeeId || '')
  };
}
