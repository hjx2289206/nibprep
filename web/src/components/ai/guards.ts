/** Canonical runtime guard for untrusted JSON-ish values at UI boundaries. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
