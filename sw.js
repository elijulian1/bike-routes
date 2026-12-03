// Service worker: lets the app open with no signal and keeps map tiles you have seen or downloaded.
// Routing, search, weather and the riding group always go straight to the network (never cached here).
const SHELL = 'shell-v1', RT = 'tiles-rt-v1', DL = 'tiles-dl-v1'
const OFM = 'tiles.openfreemap.org', MAX_AGE = 30 * 86400000, RT_MAX = 3000
const norm = u => u.replace(/^(https:\/\/tiles\.openfreemap\.org\/planet)\/[^/]+\/(\d+\/\d+\/\d+\.pbf)$/, '$1/_/$2')

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (![SHELL, RT, DL].includes(k)) await caches.delete(k)
  await self.clients.claim()
})()))

const withTimeout = (p, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); p.then(v => { clearTimeout(t); res(v) }, e => { clearTimeout(t); rej(e) }) })
const stamped = (r, body) => { const h = new Headers(r.headers); h.set('x-cached-at', String(Date.now())); h.delete('content-encoding'); h.delete('content-length'); return new Response(body, { status: 200, headers: h }) }

async function trimRT() {
  const c = await caches.open(RT), keys = await c.keys()
  if (keys.length > RT_MAX) for (const k of keys.slice(0, keys.length - RT_MAX + 300)) await c.delete(k)
}
let puts = 0
async function keep(cacheName, key, resp) {
  try {
    const copy = resp.clone(), buf = await copy.arrayBuffer()
    await (await caches.open(cacheName)).put(key, stamped(resp, buf))
    if (cacheName === RT && ++puts % 200 === 0) trimRT()
  } catch (e) { /* storage full: carry on without caching */ }
}

async function mapRequest(req, url) {
  const isTile = /^\/planet\/[^/]+\/\d+\/\d+\/\d+\.pbf$/.test(url.pathname)
  const isIndex = url.pathname.startsWith('/styles/') || url.pathname === '/planet'
  const key = isTile ? norm(req.url) : req.url
  const cached = await caches.match(key)
  if (isIndex) {
    try { const r = await withTimeout(fetch(req), 4000); if (r.ok) keep(RT, key, r); return r } catch (e) { return cached || Response.error() }
  }
  const fresh = cached && Date.now() - Number(cached.headers.get('x-cached-at') || 0) < MAX_AGE
  if (cached && (fresh || !isTile)) return cached
  try { const r = await fetch(req); if (r.ok) keep(RT, key, r); return r } catch (e) { return cached || Response.error() }
}

async function shellRequest(req) {
  const scope = self.registration.scope
  if (req.mode === 'navigate') {
    try { const r = await withTimeout(fetch(req), 3500); if (r.ok) keep(SHELL, scope, r); return r }
    catch (e) { return (await caches.match(scope)) || (await caches.match(req, { ignoreSearch: true })) || Response.error() }
  }
  const hit = await caches.match(req, { ignoreSearch: true })
  if (hit) return hit
  try { const r = await fetch(req); if (r.ok) keep(SHELL, req.url, r); return r } catch (e) { return Response.error() }
}

self.addEventListener('fetch', e => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.host === OFM) e.respondWith(mapRequest(req, url))
  else if (url.origin === self.location.origin) e.respondWith(shellRequest(req))
})
