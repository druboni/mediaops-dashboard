// A stand-in for fetch: answers from a list of [method, path-regex, body|fn]
// routes and records every call, so tests can check exactly what was sent.
export function mockFetch(routes) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET'
    const u = new URL(url)
    const path = u.pathname + u.search
    const body = opts.body ? JSON.parse(opts.body) : undefined
    calls.push({ method, path, body, headers: opts.headers })
    const route = routes.find(([m, re]) => m === method && re.test(path))
    if (!route) return new Response(JSON.stringify({ error: `no mock for ${method} ${path}` }), { status: 500 })
    const out = typeof route[2] === 'function' ? route[2]({ path, body }) : route[2]
    const status = out?.__status ?? 200
    return new Response(out === null ? '' : JSON.stringify(out), { status })
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}
