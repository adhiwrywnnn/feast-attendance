export interface AuthProfile {
  username: string;
  fullName: string;
  role: string;
  department: string;
  employeeId: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function displayValue(value: unknown, fallback: string): string {
  const result = String(value ?? '').trim();
  return result || fallback;
}

/** Keep credential material inside rpcClient; React state receives display data only. */
export function toAuthProfile(value: unknown): AuthProfile {
  const outer = record(value);
  const session = record(outer?.session) || outer;
  const username = displayValue(session?.username, '');
  if (!username) throw new Error('Sesi login tidak valid.');

  return {
    username,
    fullName: displayValue(session?.fullName, username),
    role: displayValue(session?.role, 'Employee'),
    department: displayValue(session?.department, '-'),
    employeeId: displayValue(session?.employeeId, ''),
  };
}
