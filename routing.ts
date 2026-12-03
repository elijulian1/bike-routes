// All routing/search code lives here so the provider can be swapped later.
export type LngLat = [number, number]
export interface Waypoint { id: string; lngLat: LngLat; name?: string; manualToNext?: LngLat[] }
export interface Step { text: string; type: number; at: number } // at = index into the segment's coords
export interface Segment { coords: LngLat[]; meters: number; seconds: number; manual?: boolean; steps?: Step[] }
export interface Place { label: string; lngLat: LngLat }
export type Profile = 'cycling-regular' | 'cycling-road' | 'cycling-mountain'

// HeiGIT moved the service from api.openrouteservice.org to api.heigit.org
const ORS = 'https://api.heigit.org/openrouteservice'
const PELIAS = 'https://api.heigit.org/pelias/v1'
const cache = new Map<string, Segment>()
const ckey = (p: Profile, a: LngLat, b: LngLat) => `${p}|${a}|${b}`
export const uid = () => Math.random().toString(36).slice(2, 9)
/** Re-use a saved route's geometry so loading it costs no routing requests. */
export const hasCached = (p: Profile, a: LngLat, b: LngLat) => cache.has(ckey(p, a, b))
export function primeCache(p: Profile, a: LngLat, b: LngLat, seg: Segment) { cache.set(ckey(p, a, b), seg) }

export function lineMeters(c: LngLat[]): number {
  let m = 0
  for (let i = 1; i < c.length; i++) {
    const [x1, y1] = c[i - 1], [x2, y2] = c[i]
    const R = 6371008.8, r = Math.PI / 180
    const dy = (y2 - y1) * r, dx = (x2 - x1) * r
    const h = Math.sin(dy / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin(dx / 2) ** 2
    m += 2 * R * Math.asin(Math.sqrt(h))
  }
  return m
}
/** A hand-drawn (or straight-line) segment: NOT a routed result. */
export function manualSeg(a: LngLat, b: LngLat, pts: LngLat[]): Segment {
  const coords = [a, ...pts, b]
  return { coords, meters: lineMeters(coords), seconds: 0, manual: true }
}

const NETMSG = 'Could not reach openrouteservice ("Failed to fetch"). Usually the key is mistyped or not active yet, or an ad-blocker, VPN or firewall is blocking api.heigit.org. Open Settings (gear) and press "Test key".'
async function go(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try { return await fetch(url, init) } catch { throw new Error(NETMSG) }
}

async function explain(r: Response): Promise<string> {
  if (r.status === 401 || r.status === 403) return 'openrouteservice rejected your key. Re-check it in Settings.'
  if (r.status === 429) return 'openrouteservice limit reached (free plan limits apply). Wait a minute and try again.'
  try {
    const j = await r.json()
    if (j?.error?.code === 2010) return 'A waypoint is more than 350 m from any rideable road or trail. Drag that pin closer to a road.'
    const m = j?.error?.message ?? j?.error
    if (m) return `Routing failed: ${m}`
  } catch { /* ignore */ }
  return `Routing failed (HTTP ${r.status}).`
}

/** Real CYCLING route between two points (never a driving route). */
export async function fetchSegment(a: LngLat, b: LngLat, profile: Profile, key: string): Promise<Segment> {
  const ck = ckey(profile, a, b)
  const hit = cache.get(ck)
  if (hit) return hit
  // Attempt 1: simple GET with the key in the address (same style that works for search).
  const u = new URL(`${ORS}/v2/directions/${profile}`)
  u.searchParams.set('api_key', key)
  u.searchParams.set('start', `${a[0]},${a[1]}`)
  u.searchParams.set('end', `${b[0]},${b[1]}`)
  let r: Response | null = null
  try {
    const g = await fetch(u)
    if (g.ok) r = g
    else if (g.status === 400 || g.status === 404) throw new Error(await explain(g))
  } catch (e: any) { if (!(e instanceof TypeError)) throw e /* real routing error; a TypeError is a network failure (Safari says "Load failed"), so try the fallback */ }
  // Attempt 2: POST with the key in the Authorization header (what HeiGIT documents).
  if (!r) {
    r = await go(`${ORS}/v2/directions/${profile}/geojson`, {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ coordinates: [a, b] }),
    })
  }
  if (!r.ok) throw new Error(await explain(r))
  const f = (await r.json()).features[0]
  const seg: Segment = {
    coords: f.geometry.coordinates as LngLat[],
    meters: f.properties.summary.distance,
    seconds: f.properties.summary.duration,
    // Genuine turn-by-turn instructions from the routing engine (when provided)
    steps: (f.properties.segments?.[0]?.steps ?? []).map((st: any) => ({ text: String(st.instruction), type: Number(st.type), at: Number(st.way_points?.[0] ?? 0) })),
  }
  cache.set(ck, seg)
  return seg
}

export async function geocode(text: string, focus: LngLat, key: string): Promise<Place[]> {
  const u = new URL(`${PELIAS}/search`)
  u.searchParams.set('api_key', key)
  u.searchParams.set('text', text)
  u.searchParams.set('size', '6')
  u.searchParams.set('focus.point.lon', String(focus[0]))
  u.searchParams.set('focus.point.lat', String(focus[1]))
  const r = await go(u)
  if (!r.ok) throw new Error(await explain(r))
  const j = await r.json()
  return (j.features ?? []).map((f: any) => ({
    label: f.properties.label as string,
    lngLat: f.geometry.coordinates as LngLat,
  }))
}

/** Checks the key against both search (GET) and routing (POST). Returns a plain-English result. */
export async function testKey(key: string): Promise<string> {
  if (!key) return 'Paste a key first.'
  try {
    const r = await fetch(`${PELIAS}/search?api_key=${encodeURIComponent(key)}&text=Traverse%20City&size=1`)
    if (!r.ok) return '✗ ' + await explain(r)
  } catch {
    return '✗ Cannot reach openrouteservice at all. Check your internet, and turn off ad-blockers/VPN for this page. If the key was just created, double-check it was copied completely.'
  }
  try {
    await fetchSegment([-82.9988, 39.9612], [-83.0030, 39.9650], 'cycling-regular', key)
  } catch (e: any) {
    return '✗ Search works but routing failed: ' + String(e.message ?? e)
  }
  return '✓ Key works for search and cycling routes.'
}
