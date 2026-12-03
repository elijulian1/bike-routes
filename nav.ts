// Navigation logic: pure functions (no screen code) so it can be tested on its own.
import type { LngLat, Segment } from './routing'

export interface Cue { id: string; at: number; text: string; type: number; genuine: boolean; kind: 'depart' | 'turn' | 'waypoint' | 'arrive' }
export interface NavRoute { coords: LngLat[]; cum: number[]; total: number; cues: Cue[]; wpAt: number[] }
export interface Fix { lng: number; lat: number; acc: number; speed: number | null; heading: number | null; t: number }
export interface NavState {
  progress: number; traveled: number; movingS: number; speed: number; heading: number | null
  off: boolean; offCount: number; offDist: number; rejoin: LngLat | null; arrived: boolean
  last: Fix | null; anchor: LngLat | null
}
export interface Derived { remaining: number; etaMs: number; cue: Cue | null; cueDist: number; wpN: number | null; wpDist: number }

const R = 6371008.8, RAD = Math.PI / 180
export function hav(a: LngLat, b: LngLat): number {
  const dy = (b[1] - a[1]) * RAD, dx = (b[0] - a[0]) * RAD
  const h = Math.sin(dy / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dx / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
export function bearing(a: LngLat, b: LngLat): number {
  const dl = (b[0] - a[0]) * RAD
  const y = Math.sin(dl) * Math.cos(b[1] * RAD)
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos(dl)
  return (Math.atan2(y, x) / RAD + 360) % 360
}
const adiff = (a: number, b: number) => ((b - a + 540) % 360) - 180
const lerpAngle = (a: number, b: number, k: number) => (a + adiff(a, b) * k + 360) % 360
export const compass = (b: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(b / 45) % 8]

function idxAt(cum: number[], m: number): number {
  let lo = 0, hi = cum.length - 1
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < m) lo = mid + 1; else hi = mid }
  return lo
}
export function pointAt(r: NavRoute, m: number): LngLat {
  m = Math.max(0, Math.min(r.total, m))
  const i = Math.max(1, idxAt(r.cum, m))
  const a = r.coords[i - 1], b = r.coords[i]
  const span = r.cum[i] - r.cum[i - 1]
  const t = span > 0 ? (m - r.cum[i - 1]) / span : 0
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

/** Closest point on the polyline segments lo..hi (vertex indices). */
export function project(coords: LngLat[], cum: number[], p: LngLat, lo: number, hi: number) {
  const mx = 111320 * Math.cos(p[1] * RAD), my = 110540
  let best = { d: Infinity, along: 0, pt: coords[0] as LngLat }
  for (let i = Math.max(0, lo); i < Math.min(hi, coords.length - 1); i++) {
    const ax = (coords[i][0] - p[0]) * mx, ay = (coords[i][1] - p[1]) * my
    const bx = (coords[i + 1][0] - p[0]) * mx, by = (coords[i + 1][1] - p[1]) * my
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy
    let t = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0
    t = Math.max(0, Math.min(1, t))
    const d = Math.hypot(ax + t * dx, ay + t * dy)
    if (d < best.d) best = { d, along: cum[i] + t * (cum[i + 1] - cum[i]),
      pt: [coords[i][0] + t * (coords[i + 1][0] - coords[i][0]), coords[i][1] + t * (coords[i + 1][1] - coords[i][1])] }
  }
  return best
}

/** Turn cues ESTIMATED from the line's shape (used where the router gave no instructions). */
function estimateScan(coords: LngLat[], cum: number[], from: number, to: number, id: () => string): Cue[] {
  const W = 30, found: { i: number; d: number }[] = []
  for (let i = Math.max(from, 1); i <= Math.min(to, coords.length - 2); i++) {
    let a = i; while (a > 0 && cum[i] - cum[a] < W) a--
    let b = i; while (b < coords.length - 1 && cum[b] - cum[i] < W) b++
    if (cum[i] - cum[a] < 10 || cum[b] - cum[i] < 10) continue
    const d = adiff(bearing(coords[a], coords[i]), bearing(coords[i], coords[b]))
    if (Math.abs(d) >= 40) found.push({ i, d })
  }
  const groups: { i: number; d: number }[][] = []
  for (const f of found) {
    const g = groups[groups.length - 1]
    if (g && cum[f.i] - cum[g[g.length - 1].i] <= 40) g.push(f); else groups.push([f])
  }
  return groups.map(g => {
    const best = g.reduce((m, x) => Math.abs(x.d) > Math.abs(m.d) ? x : m)
    const ad = Math.abs(best.d), right = best.d > 0
    const type = ad > 160 ? 9 : ad < 70 ? (right ? 5 : 4) : ad < 125 ? (right ? 1 : 0) : (right ? 3 : 2)
    const text = ad > 160 ? 'U-turn' : (ad < 70 ? 'Slight ' : ad < 125 ? 'Turn ' : 'Sharp ') + (right ? 'right' : 'left')
    return { id: id(), at: cum[best.i], text, type, genuine: false, kind: 'turn' as const }
  })
}

/** Joins the route's segments into one line and lists its cues, in order. */
export function buildNavRoute(segs: Segment[]): NavRoute {
  const coords: LngLat[] = [], ranges: { base: number; end: number; seg: Segment }[] = []
  segs.forEach((s, k) => {
    const base = k === 0 ? 0 : coords.length - 1
    s.coords.forEach((c, j) => { if (k === 0 || j > 0) coords.push(c) })
    ranges.push({ base, end: coords.length - 1, seg: s })
  })
  const cum = [0]
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i]))
  let n = 0; const id = () => `c${n++}`
  const cues: Cue[] = [], wpAt = [0]
  ranges.forEach(({ base, end, seg }, k) => {
    if (!seg.manual && seg.steps && seg.steps.length > 0) {
      for (const st of seg.steps) {
        if (st.type === 10) continue                                   // "arrive" handled below
        if (st.type === 11) { if (k === 0) cues.push({ id: id(), at: 0, text: st.text, type: 11, genuine: true, kind: 'depart' }); continue }
        cues.push({ id: id(), at: cum[Math.min(base + st.at, end)], text: st.text, type: st.type, genuine: true, kind: 'turn' })
      }
      if (k > 0) cues.push(...estimateScan(coords, cum, base, base, id)) // turn at the joint between two legs
    } else {
      if (k === 0) cues.push({ id: id(), at: 0, text: 'Start', type: 11, genuine: true, kind: 'depart' })
      cues.push(...estimateScan(coords, cum, k === 0 ? 1 : base, end - 1, id))
    }
    wpAt.push(cum[end])
    if (k < ranges.length - 1) cues.push({ id: id(), at: cum[end], text: `Waypoint ${k + 2}`, type: -1, genuine: true, kind: 'waypoint' })
    else cues.push({ id: id(), at: cum[end], text: 'Arrive at destination', type: 10, genuine: true, kind: 'arrive' })
  })
  cues.sort((a, b) => a.at - b.at)
  return { coords, cum, total: cum[cum.length - 1], cues, wpAt }
}

export const initialState = (): NavState => ({ progress: 0, traveled: 0, movingS: 0, speed: 0, heading: null,
  off: false, offCount: 0, offDist: 0, rejoin: null, arrived: false, last: null, anchor: null })

/** Feed one GPS reading in; get the updated navigation state out. The route itself is never changed. */
export function advance(s: NavState, r: NavRoute, f: Fix): NavState {
  if (f.acc > 100) return { ...s, last: s.last ?? f }                  // too inaccurate to trust
  const n: NavState = { ...s, last: f }
  const p: LngLat = [f.lng, f.lat]
  let v = f.speed != null && isFinite(f.speed) && f.speed >= 0 ? f.speed : null
  if (s.last) {
    const dt = (f.t - s.last.t) / 1000
    if (v === null && dt > 0.2) v = Math.min(hav([s.last.lng, s.last.lat], p) / dt, 30)
    if (dt > 0 && dt < 30 && (v ?? 0) > 0.6) n.movingS = s.movingS + dt
  }
  n.speed = v === null ? s.speed : (v < 0.3 ? 0 : s.speed * 0.5 + v * 0.5)
  // distance travelled: count only real movement (ignore GPS jitter)
  if (!s.anchor) n.anchor = p
  else {
    const step = hav(s.anchor, p)
    if (step >= Math.max(6, f.acc * 1.2) && step < 500) {   // wait until movement clearly exceeds GPS error
      n.traveled = s.traveled + step; n.anchor = p
      if (f.heading == null || !isFinite(f.heading) || (v ?? 0) < 1) n.heading = n.heading == null ? bearing(s.anchor, p) : lerpAngle(n.heading, bearing(s.anchor, p), 0.5)
    }
  }
  if (f.heading != null && isFinite(f.heading) && (v ?? 0) >= 1) n.heading = n.heading == null ? f.heading : lerpAngle(n.heading, f.heading, 0.6)
  // match to the route
  const thresh = Math.max(35, Math.min(100, f.acc * 1.5))
  const lo = idxAt(r.cum, s.progress - 150), hi = idxAt(r.cum, s.progress + 2000) + 1
  let m = project(r.coords, r.cum, p, lo, hi)
  if (m.d > thresh) { const g = project(r.coords, r.cum, p, 0, r.coords.length - 1); if (g.d < m.d) m = g }
  if (m.d <= thresh) {
    n.off = false; n.offCount = 0; n.offDist = 0; n.rejoin = null
    n.progress = m.along < s.progress && m.along >= s.progress - 20 ? s.progress : m.along
  } else {
    n.offCount = s.offCount + 1; n.offDist = m.d; n.rejoin = m.pt
    if (n.offCount >= 2) n.off = true
  }
  if (!n.off && n.progress >= r.total - 30) n.arrived = true
  return n
}

export function derive(r: NavRoute, s: NavState, plannedMps: number, now: number): Derived {
  const remaining = Math.max(0, r.total - s.progress)
  const avg = s.movingS > 0 ? s.traveled / s.movingS : 0
  const etaMps = s.movingS > 180 && avg > 0.8 ? avg : plannedMps
  const cue = r.cues.find(c => c.kind === 'waypoint' ? false : c.kind === 'depart' ? s.progress < 20 : c.at > s.progress + 5) ?? null
  const wpIdx = r.wpAt.findIndex((a, k) => k >= 1 && a > s.progress + 5)
  return { remaining, etaMs: now + remaining / Math.max(etaMps, 0.3) * 1000, cue, cueDist: cue ? Math.max(0, cue.at - s.progress) : 0,
    wpN: wpIdx >= 1 && wpIdx < r.wpAt.length - 1 ? wpIdx + 1 : null, wpDist: wpIdx >= 1 ? r.wpAt[wpIdx] - s.progress : 0 }
}
