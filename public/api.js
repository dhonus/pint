async function json(url, signal) {
  const res = await fetch(url, { signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/** Abort is a cancellation, not a failure — callers shouldn't report it. */
export const isAbort = (err) => err?.name === 'AbortError';

export function searchPins(query, bookmark) {
  const params = new URLSearchParams({ q: query });
  if (bookmark) params.set('bookmark', bookmark);
  return json(`/api/search?${params}`);
}

/** `seed` rides along because Pinterest's newer ids can't be looked up alone. */
export function getPin({ id, seed }, signal) {
  const params = seed ? `?${new URLSearchParams({ seed })}` : '';
  return json(`/api/pin/${encodeURIComponent(id)}${params}`, signal);
}

export function getRelated({ id, seed }, bookmark, signal) {
  const params = new URLSearchParams({ id });
  if (seed) params.set('seed', seed);
  if (bookmark) params.set('bookmark', bookmark);
  return json(`/api/related?${params}`, signal);
}
