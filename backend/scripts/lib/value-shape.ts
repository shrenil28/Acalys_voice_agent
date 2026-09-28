/**
 * A value reduced to its field names and value TYPES: never a value. Arrays show their first
 * element's shape. Used to capture a provider response's structure without its contents.
 */
export function shapeOf(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (Array.isArray(value)) return value.length === 0 ? [] : [shapeOf(value[0], depth + 1)];
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, shapeOf(entry, depth + 1)]));
  }
  return value === null ? "null" : typeof value;
}
