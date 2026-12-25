// Shared Glances REST API helpers. Glances has changed its API three times:
//   v3: /api/3, lists are bare arrays, rates as bytes-since-last-request
//   v4: /api/4, lists are bare arrays, *_rate_per_sec fields
//   v5: /api/5, lists are wrapped as {_key, data: [...]}, and the base field
//       names (bytes_recv, read_bytes, ...) hold per-second rates
// Each host is probed once and the answer cached, so a Watchtower update that
// changes a host's version is picked up within VERSION_TTL_MS.
const VERSION_TTL_MS = 10 * 60_000
const cache = new Map()

export async function glancesApiVersion(host, port, { fetchImpl = fetch } = {}) {
  const key = `${host}:${port}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < VERSION_TTL_MS) return hit.version
  let version = null
  for (const v of ['4', '5', '3']) {
    try {
      const res = await fetchImpl(`http://${host}:${port}/api/${v}/cpu`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) { version = v; break }
    } catch { /* try the next version */ }
  }
  // Only remember a real answer: a host that's down should be re-probed next time.
  if (version) cache.set(key, { version, at: Date.now() })
  return version ?? '4'
}

// v5 wraps list plugins; v3/v4 return the array itself.
export function glancesList(data) {
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.data)) return data.data
  return []
}

export function clearGlancesVersionCache() { cache.clear() }
