/**
 * Exotel's v2 response envelope, read defensively.
 *
 * One object: `{request_id, method, http_code, response: {code, status, error_data, data}}`.
 * A list: `{…, metadata: {page_size, next_page_uri, …}, response: [{code, status, data}, …]}`.
 * Nothing else is assumed: an entry that is not a successful object is not an item, and a body
 * of any other shape reads as nothing rather than as an empty success.
 */
export type ExotelItem = Record<string, unknown>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `response.data` of a single-object answer, or null. */
export function exotelData(body: unknown): ExotelItem | null {
  const response = isObject(body) ? body.response : undefined;
  if (Array.isArray(response)) {
    // A single write answered as a one-entry list (Exotel does this for batch-shaped requests).
    return response.length === 1 ? exotelData({ response: response[0] }) : null;
  }
  if (!isObject(response)) return null;
  const data = response.data;
  return isObject(data) ? data : null;
}

/**
 * The items of a list answer and whether another page follows, or null when the body is not a
 * list at all. An entry that failed on Exotel's side makes the whole page unreadable: skipping it
 * could hide exactly the object a scan was looking for.
 */
export function exotelList(body: unknown): { items: ExotelItem[]; more: boolean } | null {
  if (!isObject(body) || !Array.isArray(body.response)) return null;
  const items: ExotelItem[] = [];
  for (const entry of body.response) {
    if (!isObject(entry) || !isObject(entry.data)) return null;
    if (typeof entry.code === "number" && (entry.code < 200 || entry.code >= 300)) return null;
    items.push(entry.data);
  }
  const next = isObject(body.metadata) ? body.metadata.next_page_uri : undefined;
  return { items, more: typeof next === "string" && next !== "" };
}

/** An Exotel identifier as a string: they arrive as strings or as integers. */
export function exotelId(value: unknown): string | null {
  if (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}
